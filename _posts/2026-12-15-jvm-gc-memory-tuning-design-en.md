---
layout: post
title: "JVM Memory and GC Tuning in Practice: G1GC vs Generational ZGC, NMT, and JFR on JDK 25"
summary: "Heap at 60% while the pod died with Exit 137. Off-heap memory, four OOM kinds, Compact Object Headers on JDK 25, G1GC vs ZGC, and GC logs, NMT, JFR."
image: /img/og/jvm-gc-memory-tuning-design-en.png
image_alt: "JVM Memory and GC Tuning in Practice: G1GC vs Generational ZGC, NMT, and JFR on JDK 25"
category: Dev
lang: en
ref: jvm-gc-memory-tuning-design
permalink: /en/posts/jvm-gc-memory-tuning-design/
---

<dl class="facts">
  <div><dt>JDK 25</dt><dd>LTS</dd></div>
  <div><dt>Header</dt><dd>64<small>-bit</small></dd></div>
  <div><dt>G1</dt><dd>200<small>ms</small></dd></div>
  <div><dt>ZGC</dt><dd>1<small>ms</small></dd></div>
</dl>

## “The heap was at 60%, and the pod died”

A pod with a 2GiB memory limit died twice a day with `Exit 137`. The strange part was the heap. `jcmd GC.heap_info` never showed heap usage above 60%, and the GC log had not a single `Pause Full` line. The heap was fine; only the container was dying.

Three things were happening.

1. **Off-heap memory** — dynamic proxies and CGLIB classes had pushed `Metaspace` to 120MB, 300 connection-pool and Tomcat threads had reserved a 1MiB stack each, and an image-processing `ByteBuffer.allocateDirect` cache had grown freely up to `MaxDirectMemorySize` (unset, so equal to the maximum heap).
2. **A heap ratio that could not work** — `-XX:MaxRAMPercentage=50` handed 1GiB to the heap alone, then expected the other 1GiB to cover off-heap memory and page cache as well.
3. **An exit code read as the wrong thing** — `Exit 137` was taken for a heap OOM. It was the kernel's cgroup OOM killer sending `SIGKILL`, so the JVM had no chance to print an `OutOfMemoryError` or leave a heap dump.

JVM memory is not a question of “how much do I give the heap.” It is a question of **what is growing outside the heap**. That is why this article puts diagnosis before tuning.

1. **What changed for memory and GC in JDK 25** (section 1)
2. **The whole memory map — RSS is heap plus a lot** (section 2)
3. **G1GC in practice — the defaults, and what not to touch** (section 3)
4. **Generational ZGC — when to switch, and how much heap to give it** (section 4)
5. **Telling four kinds of OOM apart from Exit 137** (section 5)
6. **Three diagnostics: unified GC logging, NMT, and JFR on JDK 25** (section 6)
7. **Production checklist** (section 7)

## 1. What changed for memory and GC in JDK 25

JDK 25 arrived on September 16, 2025 as an LTS release. Three groups of changes touch day-to-day memory operations.

### 1.1 ZGC has only one mode now (JEP 490)

JDK 24 removed ZGC's **non-generational mode**. `-XX:+UseZGC` alone gives you Generational ZGC.

| Option | What actually happens |
|---|---|
| `-XX:+UseZGC` | Generational ZGC |
| `-XX:+UseZGC -XX:+ZGenerational` | Generational ZGC plus an obsolete-option warning |
| `-XX:+UseZGC -XX:-ZGenerational` | Generational ZGC plus an obsolete-option warning |

`ZGenerational` is obsolete: it prints a warning and is ignored, and in a future release, as announced, it will **not be recognized at all and the JVM will refuse to start**. If an old script, Helm chart, or Dockerfile still carries that flag, remove it now. Warnings get buried in logs, and the failure arrives the day the option expires.

### 1.2 Compact Object Headers became a product feature (JEP 519)

**Compact Object Headers**, experimental in JDK 24, became a product option in JDK 25. `-XX:+UseCompactObjectHeaders` works without `-XX:+UnlockExperimentalVMOptions`. The default is still off.

What changes: a 64-bit JVM object header is normally **8-byte mark word + 4-byte class pointer = 96 bits (12 bytes)**. This shrinks it to **64 bits (8 bytes)**. The class pointer moves into the mark word, which now carries a 22-bit class pointer and a 31-bit identity hash, with four bits reserved for Project Valhalla.

The numbers JEP 519 cites:

- SPECjbb2015: **22% less heap, 8% less CPU time**
- A different SPECjbb2015 setting: **15% fewer garbage collections** (G1 and Parallel alike)
- A highly parallel JSON parser benchmark: **10% less execution time**

Smaller objects mean a smaller heap, fewer collections, and better cache locality. But **not every object shrinks by 8 bytes.** Objects are 8-byte aligned, so only objects that had 4 bytes of padding lose a full 8 bytes; a single-`int` object stays the same size. Common shapes do benefit: `HashMap.Node` (32→24 bytes), `Long` (24→16), `byte[12]` (32→24).

Check three things when you enable it.

```bash
# 1) Is it really on?
java -XX:+UseCompactObjectHeaders -XX:+PrintFlagsFinal -version | grep UseCompactObjectHeaders

# 2) Do the CDS archives match? (JDK images ship classes_coh.jsa)
java -XX:+UseCompactObjectHeaders -Xlog:cds -version | grep -i coh
```

3. **Never combine it with `-XX:-UseCompressedClassPointers`.** The feature requires compressed class pointers. Given both, the JVM prints two warning lines, **silently disables the feature, and starts normally with exit code 0.** (`UseCompressedClassPointers` itself also draws a deprecation warning in JDK 25.) A large `-Xmx` that disables compressed oops is fine; disabling the class pointer is not.

If you run a custom runtime image from `jlink`, you have to build the CDS archive yourself — the `classes_coh.jsa` shipped in the JDK image is not in your image.

```bash
jlink --add-modules java.base,java.logging --output /opt/jre
/opt/jre/bin/java -XX:+UseCompactObjectHeaders -Xshare:dump   # generates classes_coh.jsa
```

AOT caches covered in [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/) carry the same class of trap. An AOT cache is rejected when the flag combination it was trained with (compressed oops, compressed class pointers, compact headers) differs at run time, so make the training run and the real start **flag-for-flag identical**.

And the next round is already scheduled: **JEP 534 (Compact Object Headers by Default) makes this the default in JDK 27.** At that point you turn it off with `-XX:-UseCompactObjectHeaders` instead. It is why you run `-XX:+PrintFlagsFinal` on every JDK upgrade and ask whether the defaults you knew are still the defaults.

### 1.3 JFR improved in three directions (JEP 518, 509, 520)

JDK 25 ships three JFR changes you can use for GC and memory work directly.

- **JEP 518 — Cooperative Sampling.** The old execution sampler read thread stacks asynchronously at arbitrary points, not safepoints. Fast, but wrong heuristics could crash the JVM. Now the sampler records only the target's program counter and stack pointer, queues a request, and the stack is reconstructed **at the target's next safepoint**, correcting for safepoint bias. Threads running native code keep the old path. On a collector that does as much concurrently as ZGC, profiling just became safer.
- **JEP 509 — CPU-Time Profiling (experimental, Linux).** Uses the kernel's CPU timer to sample by **CPU cycles**. The new `jdk.CPUTimeSample` event attributes CPU spent in native code to the Java method that called it. It is `@Experimental`, yet **unlike other experimental JVM features it needs no `-XX:+UnlockExperimentalVMOptions`.** The default throttle is `500/s`; in the JDK's `profile.jfc` it is `10ms`. Lost samples are reported in `jdk.CPUTimeSamplesLost`.
- **JEP 520 — Method Timing & Tracing.** Two events, `jdk.MethodTiming` and `jdk.MethodTrace`, use bytecode instrumentation to report a specific method's invocation count, average time, and stack traces. No source change, no agent. Filters look like `java.util.HashMap::resize`, and `::<clinit>` (static initializers everywhere), `com.example.OrderService` (a whole class), or `@jakarta.ws.rs.GET` work too.

## 2. The memory map — RSS is not the heap

What the container sees is `container_memory_working_set_bytes` (or `memory.current`), which is close to the **process RSS**. The memory the JVM actually uses splits like this.

| Region | What lives there | Default / control |
|---|---|---|
| Heap | objects | 1/4 of physical memory (`-XX:MaxRAMPercentage=25`), `-Xmx` |
| Metaspace | class metadata | **no limit** unless `-XX:MaxMetaspaceSize` is set |
| Compressed class space | space the class pointers address | 1GiB reserved (`-XX:CompressedClassSpaceSize`) |
| Code cache | JIT-compiled code | 240MiB (`-XX:ReservedCodeCacheSize`) |
| Direct memory | `ByteBuffer.allocateDirect`, NIO | **equal to max heap** unless `-XX:MaxDirectMemorySize` is set |
| Thread stack | one stack per thread | 1MiB (`-Xss`, Linux/x64), **2MiB on AArch64** |
| GC structures | remembered sets, marking bitmaps | proportional to heap |
| JVM internals | malloc/arenas, symbols, attach listener | inspect with `-XX:NativeMemoryTracking` |

```mermaid
flowchart LR
  A["Container limit<br/>memory.max"] --> B["Process RSS<br/>working set"]
  B --> C["Heap<br/>-Xmx"]
  B --> D["Metaspace<br/>unlimited default"]
  B --> E["Code cache<br/>240MiB"]
  B --> F["Direct<br/>= -Xmx by default"]
  B --> G["Thread stacks<br/>1MiB x N"]
  B --> H["GC structures +<br/>JVM internals"]
  C --> I["8-byte alignment<br/>header 12 to 8"]
  D --> J["classloader leak<br/>dynamic proxies"]
  G --> K["AArch64 2MiB<br/>300 threads = 600MiB"]
```

Three things to carry into practice.

First, **hundreds of megabytes live outside the heap.** In a Spring Boot service, Metaspace at 100–150MB, code cache at 50–100MB, thread stacks (200 threads × 1MiB = 200MB), direct buffers, and GC structures add up to 300–500MB without anyone noticing. With a 2GiB limit and `MaxRAMPercentage=50`, that is a 1GiB heap plus 400MB off-heap — already 1.4GiB, and a burst of allocation plus page cache sends it to 137.

Second, **Metaspace has no limit by default.** Code that keeps creating class loaders (a proxy per request, hot reloading, a script engine) leaves the heap untouched while RSS climbs. Set `-XX:MaxMetaspaceSize` and the problem surfaces as an OOM you can diagnose instead of a silent upward slope.

Third, **thread stacks are twice as large on ARM.** On AArch64 nodes such as Graviton or Ampere, the `-Xss` default is 2MiB. Same thread count, twice the stack. Virtual threads make this line item shrink dramatically ([Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/)).

## 3. G1GC in practice

G1 has been the default collector since JDK 9. Server-class machines (two or more processors, 1792MB or more of physical memory) get G1 with no configuration at all.

### 3.1 Learn the defaults first

These are the G1 tuning defaults from the JDK 25 documentation. Tuning is the act of deciding what to change, and why, starting from these values.

| Option | Default | Meaning |
|---|---|---|
| `-XX:MaxGCPauseMillis` | 200 | pause-time goal |
| `-XX:+G1UseAdaptiveIHOP` | on | adjust IHOP from observations |
| `-XX:InitiatingHeapOccupancyPercent` | 45 | starting mark threshold before observations accumulate |
| `-XX:G1HeapRegionSize` | ergonomic | about 2048 regions, up to 32MB, user range 1–512MB (power of two) |
| `-XX:G1NewSizePercent` / `-XX:G1MaxNewSizePercent` | 5 / 60 | young generation size range (of current heap) |
| `-XX:G1HeapWastePercent` | 5 | unreclaimed space allowed before ending reclamation |
| `-XX:G1MixedGCCountTarget` | 8 | collections the Space-Reclamation phase is spread over |
| `-XX:G1MixedGCLiveThresholdPercent` | 85 | old regions with more live data are skipped in Mixed |
| `-XX:GCTimeRatio` | 12 | GC time goal 1/(1+12) ≈ 8% |

`GCTimeRatio=12` means “spend up to 8% of the time in GC”; when the goal is missed, G1 grows the heap. OpenJDK has integrated a change that raises this default to 24 along with a new G1 heap-resizing policy (JDK-8247843). When you move to a newer JDK, check `-XX:+PrintFlagsFinal`. There is one more value now that can change under you.

### 3.2 `MaxGCPauseMillis` is not free

Drop 200ms to 50ms and p99 looks better, but G1 gets there by keeping the young generation small, which means **collecting more often**. Throughput falls and CPU usage rises. The practical order is:

1. Look at **p99 latency and the actual pauses in the GC log** first. If the goal is 200ms and the pauses are 15–30ms, you are already fine.
2. If pauses exceed the goal, check whether the **heap is short** (`Pause Full`, `Evacuation Failure`) before lowering the goal.
3. If tail latency really is the problem, consider **moving to ZGC** rather than shaving G1 pauses (section 4).

### 3.3 Pinning the young generation switches pause control off

This is the most common mistake. The JDK 25 documentation says it plainly:

> Only specifying **one** of `-XX:NewSize` and `-XX:MaxNewSize` fixes the young generation size to exactly that value, and **this disables pause time control.**

Pin the young generation with `-Xmn` (= `-XX:NewSize`) or `-XX:NewRatio` and G1 loses the lever it uses to meet the pause goal. People usually reach for `-Xmn` because “the young generation keeps growing and shrinking,” and in that moment G1 becomes a fixed-size collector. Handle young generation size only as a **range**, with `G1NewSizePercent`/`G1MaxNewSizePercent`.

### 3.4 Region size and humongous objects

G1 divides the heap into equal regions. By default it picks a size that yields roughly 2048 regions, capped at 32MB. One rule matters here.

**An object of half a region or more is humongous: it is allocated straight into the old generation and, as a rule, never moved.**

With an 8GiB heap, regions are 4MiB, so **every array of 2MiB or more is humongous**. A service that creates hundreds of 3MB `byte[]` per second keeps piling humongous regions into the old generation, and G1 only checks their liveness instead of moving them. Fragmentation grows and Full GC becomes likelier.

Two responses:

- **Make the objects smaller** — stream large responses, split into chunks, pre-size collections instead of letting `ArrayList` regrow every time.
- **Make the regions bigger** — `-XX:G1HeapRegionSize=16m` raises the humongous threshold to 8MiB, so a 3MB array becomes an ordinary object. In exchange you get fewer, coarser regions to collect in parallel, and more wasted space inside regions.

### 3.5 If Mixed GC never runs, the old generation fills up

G1 alternates between a Young-Only phase and a Space-Reclamation phase. When old occupancy crosses IHOP, concurrent marking starts, and the resulting Mixed collections reclaim old regions too. Regions that never get reclaimed accumulate until a Full GC.

- `G1MixedGCLiveThresholdPercent=85` — old regions more than 85% live are not even candidates. When a lot of your old generation is nearly-all-live (caches), raising this widens the net but lengthens pauses.
- `G1HeapWastePercent=5` — if reclaiming would buy less than 5%, G1 ends the reclamation phase early.
- `G1MixedGCCountTarget=8` — spreads candidate regions across eight collections. A larger value shortens each pause and lengthens the phase.

Turning off adaptive IHOP and fixing `InitiatingHeapOccupancyPercent` is a choice for **workloads whose allocation rate swings**. When observations lag and marking starts late, the old generation fills in the meantime and you get `Evacuation Failure`.

### 3.6 When this line shows up, it is a different problem

```
[9.740s][info][gc] GC(26) Pause Young (Normal) (G1 Evacuation Pause)
  (Evacuation Failure: Allocation/Pinned) 2159M->402M(3000M) 6.108ms
```

`Evacuation Failure` means **there was nowhere to move the live objects**. There are two causes.

- `Allocation` — no room at the destination. The heap is too small, or allocation outran collection.
- `Pinned` — an object could not be moved because a JNI call such as `GetPrimitiveArrayCritical` had pinned it (JEP 423 region pinning). Libraries doing compression, imaging, or encryption show up here.

Repeated evacuation failures make G1 schedule a Full GC (full compaction), which can take seconds and stop the service in the meantime. The emergency response is more heap and removing the source of fragmentation (humongous, pinned).

## 4. Generational ZGC — when to switch, and how much heap to give it

### 4.1 What it guarantees

ZGC **does not stop application threads for more than a millisecond**. Pause times are independent of heap size and hold from a few hundred megabytes to 16TB. Since JDK 24 it is generational only, separating young and old work, which improves throughput over the old non-generational ZGC.

### 4.2 The one knob that matters is `-Xmx`

ZGC collects **concurrently**. The application keeps allocating while the collector runs, so the heap has to hold two things at once:

- the **live set** — objects that survive
- **allocation headroom** — objects allocated while the collector runs

Without that room, application threads wait until memory frees up. That is an **Allocation Stall**, and it is the only thing in ZGC that looks like a long pause. The documentation puts it as “the more memory you give to ZGC the better, but wasting memory is undesirable.” As a rule of thumb, set `-Xmx` to **two to three times the live set**, and raise it when stalls appear.

### 4.3 Cut idle footprint with `SoftMaxHeapSize`

Give the heap plenty of headroom and it idles while holding memory. That is what a soft limit is for.

```bash
# Normally stay under 4GiB, but allow up to 5GiB if stalling is the alternative
java -XX:+UseZGC -Xmx5g -XX:SoftMaxHeapSize=4g -jar app.jar
```

ZGC tries not to grow past 4GiB, but if staying under it would stall the application, it uses up to 5GiB. The upper bound stays as a safety net while the everyday footprint comes down.

### 4.4 Uncommit and latency

By default ZGC **returns unused memory to the OS** (`-XX:+ZUncommit`). The delay before it does, `-XX:ZUncommitDelay`, defaults to **300 seconds**.

Two cautions.

- Setting `-Xms` equal to `-Xmx` **implicitly disables** uncommit, since the heap cannot shrink below the minimum.
- Committing and uncommitting can itself add latency. If extremely low latency is the point, set `-Xms=-Xmx` with `-XX:+AlwaysPreTouch` to page everything in at startup and give up uncommit.

As with the JIT code cache, “returning memory” is a trade between footprint and latency.

### 4.5 G1 or ZGC?

| Situation | G1GC | Generational ZGC |
|---|---|---|
| p99/p999 tail latency | pauses ranging 10–200ms | **under 1ms, independent of heap** |
| Throughput on the same CPU | **somewhat higher** | concurrent threads take CPU |
| Memory efficiency | **better on small heaps** | needs live set plus headroom |
| Heap size | comfortable to tens of GB | hundreds of MB to 16TB |
| Very high allocation rate | Full GC risk | holds if headroom exists |
| Tuning effort | many interlocking options | **`-Xmx` covers most of it** |
| Typical pick | batch, small APIs, tight pods | payments, search, game servers, large heaps |

```mermaid
flowchart LR
  A["Service profile"] --> B{"p99 goal<br/>under 10ms"}
  B -->|"no"| C["Stay on G1GC<br/>200ms default goal"]
  B -->|"yes"| D{"Heap of<br/>4GiB or more"}
  D -->|"no"| E["Tune G1 first<br/>try 50-100ms"]
  D -->|"yes"| F["Generational ZGC<br/>-XX:+UseZGC"]
  F --> G["-Xmx = live set x 2-3<br/>SoftMaxHeapSize for idle"]
  G --> H{"Allocation Stall<br/>in the log"}
  H -->|"yes"| I["raise -Xmx<br/>tune ZUncommitDelay"]
  H -->|"no"| J["try Xms=Xmx +<br/>AlwaysPreTouch"]
```

Do not switch in one step. Run the same traffic on both collectors for 30 minutes each and compare **p99, p999, throughput, RSS, and CPU**. ZGC uses more CPU, so a pod with a tight CPU limit may lose throughput. Whether you can add heap and whether there is CPU to spare are the actual deciding factors.

## 5. Four kinds of OOM, and Exit 137

`OutOfMemoryError` is not one thing. The message names the cause, and the response differs completely.

| Message | What ran out | Check | Response |
|---|---|---|---|
| `Java heap space` | the heap | `GC.heap_info`, heap dump, GC log | more heap, remove the leak, revisit `MaxRAMPercentage` |
| `Metaspace` | class metadata | NMT `Class`, loaded class count trend | fix the classloader leak, set `MaxMetaspaceSize` |
| `Compressed class space` | class pointer space (1GiB reserved) | class space under NMT `Class` | adjust `CompressedClassSpaceSize`, find the class explosion |
| `Direct buffer memory` | NIO direct buffers | `BufferPoolMXBean` (`java.nio:type=BufferPool,name=direct`) | set `MaxDirectMemorySize`, reuse buffers |
| `unable to create native thread` | thread/process limits | thread dump, `pids.max`, `ulimit -u` | bound the pools, share pools, shrink stacks |
| (no message) `Exit 137` | **cgroup memory** | `memory.events`, `dmesg`, working set | recompute the budget including off-heap, lower the heap ratio |

`Exit 137` is **128 + 9 (SIGKILL)**. The container crossed its memory limit and the kernel killed the process outright, so the JVM left nothing behind — no heap dump, no `OutOfMemoryError` stack. That is exactly the picture of “it dies even though the heap is never full” ([Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/)).

JVM exit codes help too.

- `-XX:+ExitOnOutOfMemoryError` → exits immediately with **exit code 3** right after the `OutOfMemoryError` (`os::_exit(3)`)
- `-XX:+CrashOnOutOfMemoryError` → aborts, a `SIGABRT`-family code (134)
- With neither, the OOM is **only thrown**, and the thread dies. A dead worker thread leaves the process alive, which shows up as “requests fail now and then.”

The exact message for a thread failure is `unable to create native thread: possibly out of memory or process/resource limits reached` since JDK 11 (JDK 8 said `unable to create new native thread`). The cause is not the heap but **process and thread limits**: `pids.max`, `ulimit -u`, `kernel.threads-max`, `vm.max_map_count`, or stack memory. Raising `-Xmx` makes this error arrive sooner.

## 6. Three diagnostics: unified GC logging, NMT, and JFR on JDK 25

### 6.1 Unified GC logging — leave it on

JDK 9 moved GC logging into unified logging (`-Xlog`). `-Xloggc:` and `-XX:+PrintGCDetails` are gone from practice. A production baseline:

```bash
-Xlog:gc*,gc+phases=debug:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=20m
```

- `gc*` — every tag starting with `gc` (basics, heap, pauses, metaspace)
- `gc+phases=debug` — down to `Ext Root Scanning`, `Object Copy`, and the other evacuation sub-phases
- `filecount=5,filesize=20m` — rotation. Without it, the disk fills first.
- To collect through stdout in a container: `-Xlog:gc*:stdout:time,uptime,level,tags`

How to read it:

1. Is there a `Pause Full`? If so, look at heap shortage, fragmentation, and evacuation failures first.
2. In `Pause Young` lines, does the `aM->bM(cM)` middle number (live after collection) keep climbing? Then suspect a leak.
3. Pause distribution — read the **maximum**, not the average.
4. On ZGC, grep for `Allocation Stall`.

### 6.2 NMT — the only way to count off-heap by region

```bash
# At startup (summary costs 5-10% performance, detail is heavier)
java -XX:NativeMemoryTracking=summary -jar app.jar

# Take a baseline after warm-up
jcmd <pid> VM.native_memory baseline

# Thirty minutes later, look at the difference only
jcmd <pid> VM.native_memory summary.diff
jcmd <pid> VM.native_memory detail.diff
```

`summary.diff` shows the change per region. Trimmed from the documentation's example:

```
Total: reserved=33485260KB +28KB, committed=497784KB +96KB
-      Java Heap (reserved=30916608KB, committed=393216KB)
-          Class (reserved=1048702KB,  committed=254KB)
-         Thread (reserved=35984KB,    committed=1432KB +68KB)
-           Code (reserved=247729KB,   committed=7593KB)
-             GC (reserved=1209971KB,  committed=77267KB)
```

The distinction that matters is **reserved versus committed**. With `-Xms100m -Xmx1000m` the JVM **reserves** 1000MB but only **commits** 100MB. On 64-bit, reservation is just address space; trouble comes when committed grows. Container OOM is enforced on committed memory.

Know what NMT **cannot see**. NMT tracks allocations inside the JVM. `malloc` in JNI libraries and third-party native code, and parts of the JDK class libraries, are invisible to it. So “NMT totals are flat but RSS climbs” is entirely possible. At that point you read anon regions with `pmap`/`smaps_rollup` and remove suspected JNI libraries one at a time. NMT adds two machine words as a header to every allocation, and its own memory shows up in its own numbers.

### 6.3 JFR on JDK 25 — a profiler you can leave running

JFR is designed to stay under 1% overhead. In production, recording for 60–120 seconds at a time is the practical pattern.

```bash
# Attach to a running JVM and record for two minutes
jcmd <pid> JFR.start name=heapcheck settings=profile duration=120s filename=/tmp/app.jfr

# Dump to a file / stop
jcmd <pid> JFR.dump name=heapcheck filename=/tmp/app.jfr
jcmd <pid> JFR.stop name=heapcheck

# Quick heap status
jcmd <pid> GC.heap_info
jcmd <pid> GC.class_histogram
```

The JDK 25 additions go straight to root causes.

**Find where the CPU goes (JEP 509).** On Linux, build a settings file and record:

```bash
jfr configure --input "$JAVA_HOME/lib/jfr/profile.jfc" --output /tmp/cpu_profile.jfc \
  jdk.CPUTimeSample#enabled=true jdk.CPUTimeSample#throttle=20ms
jcmd <pid> JFR.start settings=/tmp/cpu_profile.jfc duration=4m filename=/tmp/cpu.jfr
jfr view cpu-time-hot-methods /tmp/cpu.jfr
```

**Time a specific method (JEP 520).** Confirm “is this method slow” by **counting every invocation**, not by sampling.

```bash
# Instrument from startup
java -XX:StartFlightRecording:method-timing=com.example.OrderService::<init>,filename=/tmp/init.jfr -jar app.jar

# On a running JVM
jcmd <pid> JFR.start method-timing=com.example.OrderService::placeOrder duration=60s filename=/tmp/m.jfr
jfr view method-timing /tmp/m.jfr
```

The filter grammar is simple: `class` (all methods of that class), `class::method`, `::method` (all classes), `@annotation` (`@jakarta.ws.rs.GET`). Join several with semicolons. `java.io.FileDescriptor::<init>;java.io.FileDescriptor::close` finds **file descriptor leaks** by pairing creation with close. It is the first tool to reach for in this article's opening scene — a service where the heap is fine and only RSS grows.

One caveat: Method Timing/Tracing instruments bytecode, so it lives outside JFR's “under 1%” promise. Use it on **a few methods**, briefly. Wanting to time many methods at once is a job for a sampling profiler.

### 6.4 The order to look at things

```mermaid
flowchart LR
  A["Pod dies or<br/>RSS is high"] --> B{"exit code<br/>137"}
  B -->|"yes"| C["cgroup OOM<br/>budget incl. off-heap"]
  B -->|"no"| D{"OOM message<br/>present"}
  D -->|"yes"| E["section 5 table<br/>heap/Metaspace/Direct/Thread"]
  D -->|"none"| F["GC log"]
  F --> G{"Pause Full<br/>Evacuation Failure"}
  G -->|"yes"| H["heap shortage, fragmentation<br/>check humongous/pinned"]
  G -->|"no"| I["NMT baseline then diff<br/>per-region growth"]
  I --> J["JFR for CPU, methods,<br/>allocation"]
```

## 7. Production checklist

- [ ] Decided the heap ratio (`MaxRAMPercentage`) against the container limit, and budgeted **300–500MB off-heap**.
- [ ] Capped Metaspace (`MaxMetaspaceSize`). Unlimited delays diagnosis.
- [ ] Did not pin the young generation with `-Xmn` or `-XX:NewRatio` (it disables G1 pause control).
- [ ] GC logging is on and **rotating** (`filecount`/`filesize`).
- [ ] `Exit 137` and `OutOfMemoryError` are monitored as different events.
- [ ] `-XX:+HeapDumpOnOutOfMemoryError` and `-XX:HeapDumpPath` point at a **writable volume** (a container temp directory dies with the restart).
- [ ] Chose between `ExitOnOutOfMemoryError` and `CrashOnOutOfMemoryError` (exit 3 vs abort).
- [ ] On ZGC, `-Xmx` is two to three times the live set, and `Allocation Stall` is watched in the logs.
- [ ] No obsolete flags such as `-XX:-ZGenerational` remain.
- [ ] If Compact Object Headers is on, verified the CDS archive (`-Xlog:cds`) and matching AOT cache flags.
- [ ] NMT `detail` is not left on permanently (5–10% cost).
- [ ] Continuous JFR, if used, has a reduced `settings` and file rotation.

## Closing

JVM memory tuning is not “adding a few GC flags.” It is **counting what is where**. A heap at 60% is no comfort because the container kills on RSS, not on heap. And moving to ZGC to push pauses under a millisecond does not help either if Metaspace keeps growing outside the heap — the pod still dies with 137.

The order is: **turn on logging (GC log) → count the regions (NMT) → narrow the cause (JFR).** Only then touch G1's pause goal, or decide to move to ZGC. JDK 25 added three more tools to that order — 8 bytes off every object header, safer JFR sampling, and method instrumentation without touching code. The better the tools get, the more the person who decides *what to measure* first wins.

Related reading: [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/), [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/), [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/), [Timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/), [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/).
