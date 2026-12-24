---
layout: post
title: "Kafka Schema Registry and Event Schema Evolution: Avro, Protobuf Compatibility, Subject Strategies, and Spring Kafka"
summary: "Kafka schema evolution: Schema Registry 8.4.1, Apicurio 3.4.1, wire format, compatibility modes, Avro/Protobuf/JSON Schema rules, and subject strategies."
image: /img/og/kafka-schema-registry-evolution-design-en.png
image_alt: "Kafka Schema Registry and Event Schema Evolution: Avro, Protobuf Compatibility, Subject Strategies, and Spring Kafka"
category: Dev
lang: en
ref: kafka-schema-registry-evolution-design
permalink: /en/posts/kafka-schema-registry-evolution-design/
---

<dl class="facts">
  <div><dt>Confluent SR</dt><dd class="long">8.4.1</dd></div>
  <div><dt>Apicurio</dt><dd class="long">3.4.1</dd></div>
  <div><dt>Default mode</dt><dd class="long">BACKWARD</dd></div>
  <div><dt>Wire header</dt><dd class="long">5<small>B</small></dd></div>
</dl>

The moment you exchange events over Kafka, a schema stops being a type inside your code and becomes a contract between producers and consumers. Leave that contract unmanaged and a single renamed field can halt every consumer. A record that makes the deserializer throw never advances the offset, so the partition stalls forever; a topic mixing old and new messages reads differently on every replay. Schema Registry stores schema versions with globally unique IDs, checks each new version for compatibility at registration time, and lets serializers and deserializers resolve schemas by that ID.

As of the fourth week of December 2026, Confluent Platform `8.4.1` (November 2026, built on Kafka 4.4) is the latest GA line, and Schema Registry in 8.4 adds **Logical Types** (write a schema in SQL types and have it translated to Avro, Protobuf, or JSON Schema), a new **`LOGICAL` compatibility policy**, inline data quality rules, and **explicit topic-subject associations**. Development builds of the next line, `8.5.0` (`v8.5.0-933`, 2026-12-24), are on GitHub. In the open-source camp, Apicurio Registry `3.4.1` (2026-12-14, fixing the operator privilege escalation CVE-2026-133354) is the latest, and 3.4.0 (2026-12-10) graduated GitOps storage out of experimental.

This guide uses **Confluent Schema Registry 8.4.1, Apicurio Registry 3.4.1, and Spring Boot 4.2.0 / Spring Kafka 4.2.x** and lays out the decisions to make before running schema evolution in production, across six areas.

1. Why a schema registry — wire format and architecture, Confluent vs Apicurio
2. Seven compatibility modes and per-format evolution rules — Avro, Protobuf, JSON Schema, the `LOGICAL` policy, deployment order
3. Subject strategies and multi-event topics — from `AssociatedNameStrategy` to schema references, ksqlDB and Flink trade-offs
4. Spring Boot 4 / Spring Kafka in practice — pre-registration, the `use.latest.version` matrix, `ErrorHandlingDeserializer` and DLT
5. Handling breaking changes — Data Contracts domain and migration rules vs inter-topic migration
6. Production failure modes and a 12-item checklist

## 1. Why a schema registry — wire format and architecture

### 1.1 When schemas live outside a registry

A Kafka broker stores message values as raw bytes. Whether the producer serialized with Avro or wrote a JSON string, the broker does not care, and the data only means something if the consumer reads it by the same rules. Keep the schema only in code, a wiki, or release notes and three things break.

- **There is no compatibility gate.** If someone renames `customerId` to `customer_id` and deploys, nothing blocks it at registration. Consumers either fail to find the field in new messages (or throw if there is no default) or fail to read new fields in old messages.
- **Either every message carries the schema or nobody knows it.** Embedding the schema inflates messages; omitting it leaves the consumer unable to tell which version to read. Schema evolution rules (Avro schema resolution, Protobuf field numbers) only work when both the writer schema and the reader schema are known.
- **There is no history or ownership.** Which schemas a topic has been through, who changed them, and which schema reads old messages is guesswork during an incident.

A registry gives you three things. It keeps version history per **subject**, assigns each version a globally unique **schema ID**, and checks the subject's **compatibility rules** whenever a new version is registered. The message carries five bytes (or a single ID) instead of a full schema, and the consumer fetches the schema by ID to deserialize. For the bigger picture of choosing a broker and queue, see [Message Queue Comparison: Kafka, RabbitMQ, and SQS](/en/posts/message-queue-kafka-rabbitmq-sqs-design/).

### 1.2 Wire format — magic byte `0x00` plus a 4-byte schema ID

The default Confluent wire format begins with a five-byte prefix.

| Bytes | Area | Content |
|---|---|---|
| 0 | Magic byte | Format version. Always `0x00` today |
| 1–4 | Schema ID | Unsigned 4-byte integer assigned by the registry, big-endian |
| 5– | Payload | Avro binary, Protobuf, JSON Schema, or other format-specific body |

For schema ID 10, the first five bytes of the message are `00 00 00 00 0A`. Protobuf adds a **message index list** (varints selecting which message in a schema file this is) between the schema ID and the payload. The consumer verifies the first byte is `0x00`, reads the next four as the ID, calls `GET /schemas/ids/{id}` (cached), and deserializes.

A newer **header mode** drops the prefix. On Confluent Cloud and in recent clients (Java `8.1.1`+, Python, Go, and .NET `2.13.0`+, JavaScript `1.8.0`+), setting `value.schema.id.serializer` to `HeaderSchemaIdSerializer` leaves the payload untouched and writes `0x01` plus a 16-byte schema GUID to the `__value_schema_id` header. The deserializer (default `DualSchemaIdDeserializer`) looks in the header first and falls back to the prefix, so **upgrading consumers first and producers second** migrates without downtime. It does not replace the five-byte format outright; it is a gradual adoption option for topics with long-lived legacy consumers.

### 1.3 The serialization and deserialization flow

```mermaid
sequenceDiagram
  participant P as Producer
  participant SR as Schema Registry
  participant K as Kafka Broker
  participant C as Consumer
  P->>SR: Register schema
  SR-->>P: Compatibility passes, return schema ID
  P->>P: Serialize 0x00 + 4-byte ID + payload
  P->>K: Send message
  K-->>C: Deliver message
  C->>C: Check magic byte and read ID
  C->>SR: GET /schemas/ids/id
  SR-->>C: Return schema
  C->>C: Deserialize with schema
```

Two properties matter here. First, **schema IDs are global, not per subject.** The same schema content registered under two subjects shares one ID. Second, **schema lookups are cached.** Once fetched, a schema stays in client memory, so messages already covered by cached schemas keep flowing through a brief registry outage. What does need the registry is registering a new version, resolving an uncached ID, or starting a fresh producer or consumer. Even if the registry runs inside the same cluster as Kafka, you still need to design its availability, timeouts, and cache TTL separately.

### 1.4 Confluent Schema Registry vs Apicurio Registry

| Aspect | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.1 |
|---|---|---|
| License | Confluent Community License. Basic features are free; RBAC, Schema Linking, broker schema ID validation, and Data Contracts require Enterprise | Apache 2.0 |
| Unit of storage | subject (`<topic>-value`, etc.) | artifact (group + artifactId), exposed as a subject through the ccompat API |
| API | Native REST (`/subjects`, `/schemas/ids/{id}`, `/config`) | v3 native API plus the fully supported Confluent-compatible API at `/apis/ccompat/v7` and `/v8` |
| Default wire format | `0x00` + 4-byte schema ID + payload | Payload `0x00` + 4-byte contentId (`apicurio.registry.headers.enabled` defaults to false). Avro matches Confluent, but Protobuf defaults to a type reference and needs `send-type-ref=false` and `send-indexes=true` for Confluent interop |
| Default compatibility | `BACKWARD`, always enforced at registration | The ccompat compatibility-check endpoint defaults to `BACKWARD`, but registration enforces nothing until a rule is set with `PUT /config` |
| Recent changes | 8.4: Logical Types, the `LOGICAL` policy, inline data quality rules, explicit topic-subject associations | 3.4.0: GitOps storage graduated, compatibility groups actually enforced (ignored before), JSON Schema 2019-09 and 2020-12 checking |

Apicurio's **GitOps storage** (out of experimental in 3.4.0) declares registry data as `*.registry.yaml` files in a Git repository. A sidecar updates a local clone, the registry polls the commit, loads and validates everything into an inactive in-memory database, and atomically swaps blue-green. Data flows one way, from Git to the registry, and modifying API calls are rejected with `409`. It suits teams that want schema changes to go through pull requests and CI without operating an external database. Note that data format `v0` is deprecated with `v1` current, and search indexing and some API parity gaps remain.

### 1.5 Broker-side validation and client-side serialization

Schema enforcement happens at two points, and neither replaces the other.

- **At client serialization:** the serializer registers or looks up the schema, and the registry checks compatibility on registration. Data contract rules also run here.
- **Broker-side schema ID validation:** on Confluent Server (Enterprise, 30-day trial available), setting `confluent.value.schema.validation=true` and/or `confluent.key.schema.validation=true` per topic makes the broker read the schema ID from the wire format and confirm that the ID exists under a valid subject matching the topic's subject naming strategy. **It does not inspect the payload.** Null keys or values (tombstones) pass, and if one message in a batch is invalid the whole batch is discarded. `confluent.missing.id.query.range` (default `200`) bounds how far past the maximum schema ID the broker will look, and the default strategy is `AssociatedNameStrategy` with a `TopicNameStrategy` fallback.

One trap: **the subject strategy configured on a topic does not propagate to clients.** You must align the broker's `confluent.value.subject.name.strategy` with each producer's and consumer's `value.subject.name.strategy`, and the broker caches association results for `confluent.association.cache.ttl.sec` (default 300 seconds), so an association change can take up to five minutes to take effect. Even without broker validation, `ErrorHandlingDeserializer` and a DLT keep a deserialization failure from wedging a partition, as covered in [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/).

## 2. Seven compatibility modes and per-format evolution rules

### 2.1 The seven modes

A compatibility mode defines what data a new schema must be able to read. Confluent Schema Registry's default is **`BACKWARD`**, not `BACKWARD_TRANSITIVE`.

| Mode | Data the new schema can read | Typical allowed change | Client deployment order |
|---|---|---|---|
| `BACKWARD` | New schema reads data written by the previous version | Remove a field; add a field with a default | Consumers first |
| `BACKWARD_TRANSITIVE` | New schema reads data written by every previous version | Same changes, across the whole history | Consumers first |
| `FORWARD` | Previous schema reads data written by the new schema | Add a field; remove a field that had a default | Producers first |
| `FORWARD_TRANSITIVE` | Every previous schema reads new data | Same changes, across the whole history | Producers first |
| `FULL` | Both directions against the previous version | Add or remove optional fields with defaults | Either order |
| `FULL_TRANSITIVE` | Both directions against every previous version | Same changes, across the whole history | Either order |
| `NONE` | No checks | Anything | No constraint |

Confluent's docs default to `BACKWARD` because you must be able to **rewind consumers to the beginning of the topic**. `FORWARD` forces you to anticipate every future change, and in Protobuf adding a new message type is not forward compatible at all, so the docs recommend `BACKWARD_TRANSITIVE` for Protobuf. Kafka Streams supports only `BACKWARD`.

When do you need `*_TRANSITIVE`? When consumers replay from the beginning, when several consumers lag at different versions, or when a deployment can skip versions. Comparing only against the previous version lets a new schema pass while it cannot read data written three versions ago. On the other hand, comparing against the entire history accumulates small restrictions, so a topic with a short history and no replay can stay on `BACKWARD`.

### 2.2 Avro evolution rules

| Allowed change | BW | FW | Full |
|---|---|---|---|
| Add optional field | ✔ | ✔ | ✔ |
| Remove optional field | ✔ | ✔ | ✔ |
| Add required field | | ✔ | |
| Remove required field | ✔ | | |
| Add union variant | ✔ | | |
| Remove union variant | | ✔ | |
| Widen a scalar (int→long→float→double, string↔bytes) | ✔ | | |
| Narrow a scalar | | ✔ | |

Avro resolves fields by comparing the reader and writer schemas. An **"optional" field here is one with a default value or a nullable type**. When adding a field, give it a default or make the union's `default` match its first branch.

```json
{
  "name": "couponCode",
  "type": ["null", "string"],
  "default": null
}
```

With `["null", "string"]` and `"default": null`, the default matches the first branch and the schema is valid. Writing `["string", "null"]` with `"default": null` makes Avro reject the schema because the default does not match the first branch. Adding a required field without a default means the new schema cannot read old data: **not backward compatible, forward compatible only**. Removing a required field lets the new schema ignore the extra value in old data (backward), but old consumers cannot find the field in new data (not forward).

Names are part of the contract too. Renaming an Avro namespace or record produces an entirely different schema, and with `specific.avro.reader=true` the generated class mapping breaks as well. If you must rename, align Avro `aliases` and plan to ship the regenerated class package together.

### 2.3 Protobuf evolution rules

| Allowed change | BW | FW | Full |
|---|---|---|---|
| Add optional field (e.g. `optional`) | ✔ | ✔ | ✔ |
| Remove optional field | ✔ | ✔ | ✔ |
| Add required field | | | |
| Remove required field | ✔ | | |
| Add oneof variant | ✔ | | |
| Remove oneof variant | | ✔ | |
| Widen a scalar type | ✔ | ✔ | ✔ |
| Narrow a scalar type | ✔ | ✔ | ✔ |

A Protobuf field's identity is its **number**, not its name. Renaming has no wire effect, but changing a number or reusing a retired one makes old data decode as a different field. The Protobuf language guide recommends marking removed fields with `reserved` for both number and name. Confluent Schema Registry does not require `reserved` on removal because its transitive checks can catch conflicts, but `reserved` remains a safeguard for other tools and for non-transitive modes.

`oneof` has extra rules. Removing a field from a oneof is backward incompatible, and moving existing fields into a oneof is backward incompatible unless you move a single field into a brand-new oneof. Proto3 `optional` provides explicit presence and counts as an optional field, so adding and removing it are both full-compatible. Note that some other implementations do not validate `FORWARD` or `FORWARD_TRANSITIVE` for Protobuf, so rather than memorizing Confluent's table alone, make `BACKWARD_TRANSITIVE` the default for Protobuf.

### 2.4 JSON Schema evolution rules and policies

JSON Schema compatibility depends on the policy (`compatibilityPolicy`: `STRICT` by default, or `LENIENT`) and the content model (`additionalProperties` `true` or omitted for open, `false` for closed).

| Allowed change | LENIENT | STRICT + open | STRICT + closed |
|---|---|---|---|
| Add optional field | BW, FW, Full | FW | BW |
| Remove optional field | BW, FW, Full | BW | FW |
| Add required field | FW | FW | Not allowed |
| Remove required field | BW | BW | Not allowed |
| Add union/oneof variant | BW | BW | BW |
| Remove union/oneof variant | FW | FW | FW |
| Widen a scalar | BW | BW | BW |
| Narrow a scalar | FW | FW | FW |

The asymmetry comes from the content model. An **open model** lets a producer send properties the schema does not declare, so adding an optional field is forward compatible only; a **closed model** rejects undeclared properties, so adding an optional field is backward compatible only. That is why JSON Schema struggles to make optional field addition and removal full-compatible the way Avro and Protobuf do. The `LENIENT` policy assumes the robustness principle (producers behave as if closed, consumers ignore unknown properties) and allows both optional additions and removals as full-compatible, though adding a union variant is still not full.

Confluent Platform 8.4 adds a third policy, **`LOGICAL`**. For JSON Schema it applies the `STRICT` rules, and across Avro, Protobuf, and JSON Schema it adds checks based on how Flink or Iceberg maps the schema to SQL: for example, it rejects Avro `long`→`double`, Protobuf `int32`→`int64` widening under `FULL`, JSON Schema `integer`→`number`, and self-referencing types. `LOGICAL` always conflicts with `FORWARD` and `FORWARD_TRANSITIVE` (every new version after the first is rejected) and combines with `NONE` to return error code `42203`. Before enabling it globally, call `GET /config/{subject}?defaultToGlobal=true` to find subjects inheriting the global policy and pin each subject's `compatibilityPolicy` to what it currently inherits. For the same principles applied to APIs, see [API Versioning and Backward Compatibility](/en/posts/api-versioning-backward-compatibility-design/) and [gRPC in Production](/en/posts/grpc-production-design/).

### 2.5 Deployment order by compatibility mode

```mermaid
flowchart TB
  subgraph BW["BACKWARD · new schema reads old data"]
    direction TB
    A1["1. Register new schema in CI"] --> A2["2. Deploy consumers with new schema"] --> A3["3. Deploy producers with new schema"]
  end
  subgraph FW["FORWARD · old schema reads new data"]
    direction TB
    C1["1. Register new schema in CI"] --> C2["2. Deploy producers with new schema"] --> C3["3. Deploy consumers with new schema"]
  end
  subgraph FULL["FULL · compatible both ways"]
    direction TB
    D1["1. Register new schema in CI"] --> D2["2. Deploy producers or consumers<br/>in either order"]
  end
```

Get the order wrong and you get an outage even though the schema is compatible. Under `BACKWARD`, deploying the producer first forces old-schema consumers to read new data, a direction `BACKWARD` does not guarantee. Under `FORWARD`, deploying consumers first can leave new-schema consumers unable to read old data. Change a mode with `PUT /config` (global) or `PUT /config/{subject}`; REST calls override the global value in the properties file.

## 3. Subject strategies and multi-event topics

### 3.1 Subjects and schema IDs

A **subject** is the unit of compatibility checking and version history. Registering a new schema bumps the subject's version and issues a new schema ID. Configuration can be overridden per subject, so you can keep `BACKWARD` globally and run one topic as `FULL_TRANSITIVE`. How a topic name maps to a subject name is the job of the **subject name strategy**.

### 3.2 The four subject name strategies

| Strategy | Subject name | Compatibility scope | Notes |
|---|---|---|---|
| `AssociatedNameStrategy` | The subject explicitly associated with the topic; falls back to `TopicNameStrategy` if none | The associated subject | Default on Java clients 8.3.0+. The association prevents subject deletion |
| `TopicNameStrategy` | `<topic>-key`, `<topic>-value` | Whole topic (all record types) | Default fallback. Assumes one schema per topic |
| `RecordNameStrategy` | Fully qualified record name | Same record name across all topics | Multiple event types per topic; no per-topic isolation |
| `TopicRecordNameStrategy` | `<topic>-<fully qualified record name>` | Per record type within a topic | Multiple event types per topic; topics evolve independently |

**`AssociatedNameStrategy`** uses the **explicit topic-subject associations** introduced in Confluent Platform 8.4. Set `confluent.value.association` or `confluent.key.association` on the topic and it points directly at a subject: a new topic can reuse an existing subject's schema, and the subject cannot be deleted while a topic uses it. On supported clients (Java Confluent serializers 8.3.0+, patch releases 8.0.4, 8.1.2, 8.2.2, `kafka-clients` 4.1.0+, Python and Go 2.14.0+, Node.js 1.9.0+, .NET 2.14.0+) this is the default, and without an association `subject.name.strategy.fallback.type` chooses `TOPIC` (default), `RECORD`, `TOPIC_RECORD`, or `NONE`. The trap is **older clients**: Java clients before 8.3.0 do not read associations and derive the subject from the topic name, so instead of the associated subject `Customer` they register `customer-signups-value` and split the schema into two subjects.

`TopicNameStrategy` is the simplest and the only one ksqlDB supports. `RecordNameStrategy` lets one topic carry different event types, but loses the "this topic carries only this type" constraint (the set of event types can grow unbounded) and shares one version history for a record name across all topics. `TopicRecordNameStrategy` scopes that constraint to a topic, letting different topics carry different versions. Only `RecordNameStrategy` lets replicated topics renamed by Replicator reuse the original subject.

### 3.3 Choosing a strategy

```mermaid
flowchart TB
  V["value.subject.name.strategy"] --> T["TopicNameStrategy<br/>subject = topic-value"]
  V --> R["RecordNameStrategy<br/>subject = com.shop.OrderCreated"]
  V --> TR["TopicRecordNameStrategy<br/>subject = orders-com.shop.OrderCreated"]
  T --> T1["One schema per topic<br/>ksqlDB and default pipelines"]
  R --> R1["Compatibility per record name<br/>many event types in a topic"]
  TR --> TR1["Per record type inside a topic<br/>different versions per topic allowed"]
```

### 3.4 Multi-event topics and schema references

Carrying `OrderCreated`, `OrderShipped`, and friends in one topic is common in event sourcing and domain event streams (see [Event Sourcing and CQRS in Production](/en/posts/event-sourcing-cqrs-production-design/)). There are three options.

1. **`RecordNameStrategy` / `TopicRecordNameStrategy`** — each event type evolves independently. The topic-to-type constraint is gone, so any type can land in the topic, and downstream tools must know subject names.
2. **Schema references plus a wrapper schema** — a top-level wrapper record references the event records (union or oneof) and `TopicNameStrategy` keeps the topic-to-schema constraint. Schema references are supported in Confluent Platform 5.5.0+ and Confluent Cloud for Avro, Protobuf (`import`), and JSON Schema (`$ref`). When the event types are a known, bounded set and ksqlDB or Flink consumes them, this is the safe choice. For Avro and JSON Schema serializers, top-level unions and oneofs require turning off auto-registration with `auto.register.schemas=false` and using `use.latest.version=true`.
3. **One event type per topic** — simplest and best for tool compatibility.

**ksqlDB** uses only `TopicNameStrategy` and does not support multiple schemas in a topic. **Flink SQL** recommends schema references with `TopicNameStrategy`; a topic using `RecordNameStrategy` or `TopicRecordNameStrategy` is initially inferred as a `VARBINARY` table, so you must list the subjects manually: `ALTER TABLE ... SET ('value.format'='avro-registry', 'value.avro-registry.subject-names'='com.example.OrderEvent;com.example.ShipmentEvent')`. Each entry must exactly match both the registered subject name and the fully qualified record name inside the schema, and with `TopicRecordNameStrategy` it must include the topic-name prefix.

### 3.5 Which strategy to pick

Start with `TopicNameStrategy`. On 8.3.0+ clients and an 8.4 registry the default is `AssociatedNameStrategy`, but with no association it falls back to `TopicNameStrategy`, so behavior is identical. Adding an explicit association buys subject deletion protection and schema reuse, so create one for new topics. If a topic must carry multiple event types, first check whether ksqlDB or Flink compatibility is needed and prefer references plus a wrapper; otherwise use `TopicRecordNameStrategy`.

## 4. Spring Boot 4 / Spring Kafka in practice

### 4.1 Versions and dependencies

As of December 2026 the current lines are Spring Boot `4.2.0` (2026-11-19) and Spring for Apache Kafka `4.2.0` (2026-11-19, `kafka-clients` 4.4.0, Spring Framework 7.1) plus patch `4.2.1`. **Confluent serializers are not part of Spring Boot.** Add `io.confluent:kafka-avro-serializer` (or `kafka-protobuf-serializer`, `kafka-json-schema-serializer`) as a separate dependency and align its version with the 8.4.x registry. Spring Boot's Kafka auto-configuration passes `spring.kafka.properties` (common) plus `spring.kafka.producer.properties` and `spring.kafka.consumer.properties` straight to the Kafka client, so Confluent properties go there too.

### 4.2 application.yml example

```yaml
spring:
  kafka:
    bootstrap-servers: kafka:9092
    properties:
      schema.registry.url: http://schema-registry:8081
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: io.confluent.kafka.serializers.KafkaAvroSerializer
      properties:
        auto.register.schemas: false
        use.latest.version: true
        latest.compatibility.strict: true
    consumer:
      group-id: order-events
      auto-offset-reset: earliest
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.key.delegate.class: org.apache.kafka.common.serialization.StringDeserializer
        spring.deserializer.value.delegate.class: io.confluent.kafka.serializers.KafkaAvroDeserializer
        specific.avro.reader: true
```

### 4.3 The `auto.register.schemas`, `use.latest.version`, `latest.compatibility.strict` matrix

These three settings belong together. Condensed from Confluent's behavior table with a production lens:

| `auto.register.schemas` | `use.latest.version` | `latest.compatibility.strict` | Behavior |
|---|---|---|---|
| `true` (default) | Any | Any | Derives a schema from the object and tries to register it. Overrides the other two — development only |
| `false` | `true` | `false` | Uses the latest subject version as-is for serialization, no compatibility check |
| `false` | `true` | `true` (default) | Checks the latest version is backward compatible with the object's schema and throws if not |
| `false` | `false` (default) | Any | Looks up by the object-derived schema. If it differs slightly from the registered one, `Schema not found` |

The production combination is **CI/CD pre-registration plus `auto.register.schemas=false`**. Blocking producers from registering at runtime moves compatibility failures to the build pipeline, where they stop the release. With `use.latest.version=true` the serializer uses the latest registered version of the subject instead of deriving one from the object. Lowering `latest.compatibility.strict` to `false` is for the cases the docs call out — subtle differences such as Protobuf's `google.protobuf.Timestamp` becoming `.google.protobuf.Timestamp` with a leading dot on the client, or schema reference combinations — and the reason belongs in a comment or an ADR.

### 4.4 CI/CD compatibility check and pre-registration

Checking compatibility without registering gives a clean failure gate.

```bash
# Check compatibility without registering
curl -sS -X POST \
  -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data '{"schemaType":"AVRO","schema":"..."}' \
  'http://schema-registry:8081/compatibility/subjects/orders-value/versions/latest?verbose=true'
```

If `is_compatible` is `false`, `messages` explains each violation. The Confluent Schema Registry Maven plugin's `schema-registry:test-compatibility` and `schema-registry:register` goals put the same check into the build. Once it passes, register with `POST /subjects/{subject}/versions`. Do not give the producer application register permission; only CI registers. Match the version target to your mode too: `.../versions/latest` checks the latest version only, while `.../versions` checks every previous version (transitive).

### 4.5 Deserialization pitfalls and DLT

- **`specific.avro.reader=true`** — the default is `false`, which returns `GenericRecord`. Passing generated classes into a `@KafkaListener` then throws `ClassCastException`. For Protobuf set `specific.protobuf.value.type` (or the concrete type for JSON Schema).
- **`ErrorHandlingDeserializer`** — turns a failed record into a `null` value plus a `springDeserializerExceptionValue` header so `poll` keeps going. A record listener sees the header, skips the listener method, and hands the record to the error handler. In a batch listener the failed record arrives inside the list with a `null` value, so check for it yourself.
- **DLT and byte payloads** — when `DefaultErrorHandler` and `DeadLetterPublishingRecoverer` send a deserialization failure to `<topic>.DLT` (default suffix `-dlt` since Spring Kafka 3.3), the record value is `byte[]`. Unless the DLT producer's value serializer passes raw bytes through (for example `DelegatingByTypeSerializer`), publishing to the DLT fails too. Details are in [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/).
- **Deleted schema IDs** — even with `use.latest.version=true`, the deserializer still looks up the schema ID embedded in each message. As the docs state, if that ID has been deleted, deserialization fails with `Schema not found`. Never hard-delete a subject or schema ID that retained topics still reference.
- **Registry outage** — schemas are cached on the client, so cached lookups survive. Starting a new producer or consumer, registering a version, or re-fetching after `latest.cache.ttl.sec` expires waits on the registry. Set timeouts and retries so registry latency does not block application startup.

### 4.6 What changes in Spring Kafka 4.2

Directly relevant to DLT and retries: `DefaultErrorHandler` and `DefaultAfterRollbackProcessor` gain `maxRecoveryFailures` to stop redelivering when the recoverer keeps throwing (for example when the DLT topic is unavailable). The container also gains `awaitAsyncResultsOnStop`, which waits up to `shutdownTimeout` for in-flight async results and commits their offsets on stop. Also, batch and non-batch listener observations now share low-cardinality meter tags, so Prometheus dashboards and recording rules may need tag updates.

## 5. Handling breaking changes — Data Contracts vs inter-topic migration

### 5.1 Changes compatibility modes cannot absorb

Field renames, type changes that alter meaning, and splitting or merging events cannot pass compatibility rules. Here you bump a major version and either run **old and new consumers on the same topic** or **create a new topic**.

### 5.2 Inter-topic migration

Create a new topic (`orders.v2`), backfill it by translating data from the old topic, then move consumers to the exact correlated offset in the new topic. Two common bridge implementations:

- **Application dual-write or outbox:** publish to both schemas. Solve the atomicity of dual writes with the outbox table and relay from [Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/).
- **CDC from the source of truth into the new topic:** read database changes with [CDC with Debezium and PostgreSQL](/en/posts/cdc-debezium-postgresql-production-design/) and translate them into the new topic.

The hard part is the cutover point. You must correlate offsets between the two topics so consumers start the new topic at exactly the right point with no gaps, and roll back to the same point if something goes wrong. You get complete isolation at the cost of significant operational work and cutover risk. It works with any registry — even with no registry at all.

### 5.3 Data Contracts migration rules and domain rules

**Data Contracts** in Confluent Schema Registry (7.4+) provide declarative **migration rules** for breaking changes within one topic. The requirements are explicit: it works only on **Confluent Enterprise or Confluent Cloud with the Stream Governance Advanced package**, not on the Community edition. On self-managed deployments, add `resource.extension.class=io.confluent.kafka.schemaregistry.rulehandler.RuleSetResourceExtension` to the Schema Registry properties.

The procedure:

1. Set `compatibilityGroup` in the subject config. For example, put an arbitrary metadata key `application.major.version` in the schema's `metadata.properties` and set `compatibilityGroup` to that key; compatibility checks then compare only versions with the same value.
2. Register the new major version with metadata `application.major.version: "2"`. The 1→2 change may be incompatible and still pass.
3. Attach `migrationRules` to the new schema. `UPGRADE` transforms old messages for new consumers, `DOWNGRADE` transforms new messages for old consumers, and `UPDOWN` runs both. If versions are more than one major apart, rules apply transitively (1→2→3).
4. Pin consumers to the group with `use.latest.with.metadata=application.major.version=2` and `latest.cache.ttl.sec=300`, so they only see the latest schema in that group.

```json
{
  "ruleSet": {
    "migrationRules": [
      {
        "name": "changeSsnToSocialSecurityNumber",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "UPGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'ssn'}), {'socialSecurityNumber': $.'ssn'}])"
      },
      {
        "name": "changeSocialSecurityNumberToSsn",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "DOWNGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'socialSecurityNumber'}), {'ssn': $.'socialSecurityNumber'}])"
      }
    ]
  }
}
```

Adding the `io.confluent:kafka-schema-rules` dependency registers the JSONata executor as the `JSONATA` rule type. Avro, Protobuf, and JSON Schema all have a JSON representation, so rules transform messages at the JSON level. Once every consumer is upgraded, the `DOWNGRADE` rule can be removed.

**Domain rules** express quality and transformation constraints on the schema itself. `kind` is `CONDITION` or `TRANSFORM`, and `mode` is `WRITE` on serialization, `READ` on deserialization, or `WRITEREAD` for both. `type` is the Common Expression Language (`CEL`, or `CEL_FIELD` per field) or JSONata; `onSuccess` and `onFailure` default to `NONE` and `ERROR`, and for two-mode rules such as `WRITEREAD` you list two actions separated by a comma (for example `"NONE,ERROR"`). Message-level CEL rules receive a `message` variable, and sensitive fields carry tags such as `confluent:tags: ["PII"]` that policies can target. In 8.4 you can embed inline data quality rules in the schema text itself; they run only when the client enables `validation.rules.execution`, only during serialization, and unlike regular rules they also run on referenced schemas (regular rules run on the root schema only). 8.4 also adds Decimal, timestamp, and Variant functions to the `CEL` and `CEL_FIELD` executors.

Know the limits. Rules generally run only on the root schema (inline rules excepted), Kafka Connect on Confluent Cloud does not execute rules, neither Flink SQL nor ksqlDB executes rules on either platform, non-Java clients do not yet support the `DLQ` action, and JavaScript and .NET do not support Protobuf migration rules. Confluent Control Center does not display metadata or rules on the schema view.

### 5.4 Intra-topic migration flow

```mermaid
sequenceDiagram
  participant P as Producer v2
  participant T as Same topic orders
  participant C1 as Old consumer v1
  participant C2 as New consumer v2
  P->>T: Write with v2 schema
  T-->>C1: Deliver v2 message
  C1->>C1: DOWNGRADE rule transforms to v1
  T-->>C2: Deliver existing v1 message
  C2->>C2: UPGRADE rule transforms to v2
```

### 5.5 Open-source and alternative strategies

| Strategy | Registry | Cutover risk | Cost | When it fits |
|---|---|---|---|---|
| Inter-topic migration | Any | Medium (offset correlation and rollback) | High build and ops effort | Apicurio or open-source setups without rule executors; you want full topic isolation |
| Migration rules | Confluent Enterprise or Cloud Advanced 7.4+ | Low | License | Old and new consumers coexist on one topic and switch gradually |
| Consumer upcasting | Any | Low | Application code | Few events and simple transforms; the same idea as upcasters in [Event Sourcing and CQRS](/en/posts/event-sourcing-cqrs-production-design/) |
| Parallel publish to a new topic (outbox) | Any | Low | Topic and bridge management | Long coexistence and easy rollback |

Apicurio Registry 3.4.1 has `VALIDITY`, `COMPATIBILITY`, `INTEGRITY`, and `GOVERNANCE` content rules, and compatibility groups that are actually enforced from 3.4. It does not, however, have rule executors that transform messages between versions the way Confluent's JSONata and CEL migration rules do, so on open source the realistic choices are inter-topic migration or consumer upcasting.

## 6. Production failure modes and checklist

### 6.1 Common failures and responses

| Symptom | Likely cause | Response |
|---|---|---|
| `Schema not found` on serialization | `auto.register.schemas=false` and the client-derived schema differs slightly from the registered one (Protobuf leading dot, reference versions) | `use.latest.version=true`, `latest.compatibility.strict=false` if justified, align generated descriptors |
| `409 Conflict` on registration | Compatibility violation | Inspect violations with `?verbose=true`, revisit the mode or the change |
| Consumer partition stalls, same exception repeats | Poison pill with a broken magic byte or deleted schema ID | `ErrorHandlingDeserializer` plus DLT, alert on it |
| Old consumers fail on new messages | Producer deployed first under `BACKWARD`, required field removed | Follow the mode's deployment order, consider transitive |
| Two subjects for the same schema | Old client library cannot read associations | Upgrade to supported versions (Java 8.3.0+), clean up duplicates |
| Replay fails | Subject or schema hard-deleted | Restrict deletes, protect with associations |
| Startup or registration fails during a registry outage | Uncached ID lookup, new version registration | Registry availability, timeouts, retries, review `latest.cache.ttl.sec` |

### 6.2 A 12-item production checklist

- [ ] Every topic has an event contract (schema, owner, compatibility mode), and you decided explicitly whether to keep the default `BACKWARD`.
- [ ] Topics that replay or have lagging consumers were evaluated for `BACKWARD_TRANSITIVE` or `FULL_TRANSITIVE`, and Protobuf topics default to `BACKWARD_TRANSITIVE`.
- [ ] The subject strategy is chosen, and clients run versions that support `AssociatedNameStrategy` (Java 8.3.0+, etc.).
- [ ] Production producers run with `auto.register.schemas=false`, and only CI/CD registers schemas.
- [ ] CI gates the release on `/compatibility/subjects/{subject}/versions/latest?verbose=true` or the Maven `test-compatibility` goal.
- [ ] The `use.latest.version` and `latest.compatibility.strict` combination was chosen deliberately, and the reason for `strict=false` is documented.
- [ ] Consumers are wrapped in `ErrorHandlingDeserializer`, `specific.avro.reader=true` (or the concrete Protobuf type) is set, and deserialization failures go to a DLT.
- [ ] The deployment order for each mode (consumers first for Backward, producers first for Forward) is written into the release procedure.
- [ ] A deletion policy and association protection ensure no subject or schema ID referenced by retained messages is deleted.
- [ ] If broker schema ID validation is enabled: Enterprise license, `confluent.value.schema.validation`, and matching subject strategies on broker and clients are confirmed.
- [ ] For JSON Schema, the `STRICT`/`LENIENT` policy and `additionalProperties` are decided, and inheriting subjects were checked before enabling `LOGICAL` globally.
- [ ] Breaking changes have a chosen path (inter-topic migration, migration rules, or consumer upcasting), and registry outages, cache TTL, and monitoring are reviewed.

### 6.3 Related posts

- [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/)
- [Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/)
- [CDC with Debezium and PostgreSQL](/en/posts/cdc-debezium-postgresql-production-design/)
- [Event Sourcing and CQRS in Production](/en/posts/event-sourcing-cqrs-production-design/)
- [Message Queue Comparison: Kafka, RabbitMQ, and SQS](/en/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [API Versioning and Backward Compatibility](/en/posts/api-versioning-backward-compatibility-design/)
- [gRPC in Production](/en/posts/grpc-production-design/)

---

The point of schema evolution is not writing schemas well but **making a machine decide at registration time what a change would break**. Whether you run Confluent Schema Registry 8.4.1 or Apicurio Registry 3.4.1, the principles are the same: a wire format with a schema ID, a compatibility mode per subject, and a deployment order that matches the mode. Turn off auto-registration in production producers, gate releases on CI compatibility checks, run clients that support `AssociatedNameStrategy`, and move breaking changes through migration rules or inter-topic migration — and schema changes become part of the release process instead of an outage.
