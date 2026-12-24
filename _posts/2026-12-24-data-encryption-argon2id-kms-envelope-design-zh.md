---
layout: post
title: "密码散列与数据加密实战设计：Argon2id、Envelope Encryption、KMS 轮换与 Blind Index"
summary: "从 OWASP 最低标准与 RFC 9106、Spring Security 7 的 Argon2 默认值陷阱，到 AES-256-GCM 信封加密、KMS 轮换误区与 Blind Index，一篇讲透实战设计。"
image: /img/og/data-encryption-argon2id-kms-envelope-design-zh.png
image_alt: "密码散列与数据加密实战设计：Argon2id、Envelope Encryption、KMS 轮换与 Blind Index"
category: 开发
lang: zh
ref: data-encryption-argon2id-kms-envelope-design
permalink: /zh/posts/data-encryption-argon2id-kms-envelope-design/
---

<dl class="facts">
  <div><dt>OWASP 最低</dt><dd class="long">19 MiB</dd></div>
  <div><dt>Spring 默认</dt><dd class="long">16 MiB</dd></div>
  <div><dt>KMS 轮换</dt><dd class="long">365 天</dd></div>
  <div><dt>AES-GCM</dt><dd class="long">96-bit</dd></div>
</dl>

保护密码和保护个人信息都叫“加密”，但**算法、密钥管理和失效方式完全不同**。密码只需要散列一次，永远不需要还原，所以用 Argon2id 这类内存硬单向函数保存；姓名、电话号码、地址这类需要再次展示的个人信息，则用只有持密钥才能解密的对称加密保存。把两者混在一起，就会出现经典事故：把密码存成可解密的形式，或者把需要检索的个人信息散列掉。

截至 2026 年 12 月，基准文档很明确。密码散列看 **OWASP Password Storage Cheat Sheet** 和 **RFC 9106（Argon2）**，对称加密看 **NIST SP 800-38D（AES-GCM）**，密钥管理看 **AWS KMS 密钥轮换文档**。但把这些数字直接交给框架默认值就会踩坑。Spring Security 7 的 `Argon2PasswordEncoder.defaultsForSpringSecurity_v5_8()` 使用 16 MiB 内存，**低于 OWASP 最低的 19 MiB**。AWS KMS 自动轮换只更换密钥材料，**不会重新加密已有的 DEK 或数据**。

本文分六个部分，讲清上线前必须确定的设计。

1. 密码散列与数据加密的区别、威胁模型
2. Argon2id 参数与 Spring Security 7 的 `PasswordEncoder` 设计
3. AES-256-GCM 信封加密、AAD 绑定与 PostgreSQL 模式
4. AWS KMS 密钥轮换的真实行为，以及重新包装与全量重加密
5. 用 Blind Index 做完全匹配查询：规范化、截断、密钥轮换
6. 运维、故障应对、检查清单与相关文章

## 1. 密码散列与数据加密是两回事

### 1.1 散列不可逆，加密有钥匙才能还原

保存密码的目标是：不知道原始密码，也能确认输入的是否相同。验证时用同样的方式对输入做散列并与存储值比较。原始值必须无法取出，能取出来本身就是漏洞。OWASP 明确要求密码不要使用可逆加密，只有在确实必须拿到明文的例外场景（例如要把密码原样交给只支持老式接口的外部系统）才允许加密。

个人数据加密的目标正相反：有权限的应用要能再次读出，而拿到数据库转储或备份的攻击者读不出来。这里解密是正常操作，所以要设计密钥放在哪里、如何轮换，以及应用被入侵时会暴露到什么程度。

| 项目 | 密码散列 | 个人数据加密 |
|---|---|---|
| 目标 | 不知道原文也能确认一致 | 需要再次读出原文 |
| 算法 | Argon2id、scrypt、bcrypt、PBKDF2 | AES-256-GCM（AEAD） |
| 密钥 / 盐 | 每个用户随机盐，参数写在散列里 | KMS KEK ＋ 行或主体级 DEK |
| 泄露时 | 用离线破解成本拖时间 | 没有密钥就无法解密 |
| 轮换 | 下次登录时重新散列 | 重新包装 KEK，必要时全量重加密 |
| 检索 | 原理上不可能 | 只能通过 Blind Index 做完全匹配 |

### 1.2 先确定威胁模型

加密设计取决于防的是谁。同样是 AES-256-GCM，密钥放在不同位置能挡住的攻击也不同。

- **数据库转储或备份泄露**：SQL 注入、快照误共享、备份磁带丢失。散列和信封加密直接应对这一类。
- **应用服务器被入侵**：环境变量、进程内存、配置文件都可能被读取。用了 KMS，KEK 不会外泄，但**运行中的应用拥有解密权限**，攻击者在那一刻仍能读到数据。要用租户级、主体级密钥缩小影响范围，并把 KMS 权限和 CloudTrail 审计一起设计。
- **内部人员（DBA、运维）**：只有数据库权限、没有 KMS 权限时只能看到密文；反过来，`kms:Decrypt` 权限给得太宽，内部人员一样能解密。
- **物理磁盘或存储被拿走**：TDE 和磁盘加密能防住，但防不了应用层入侵或 SQL 注入。不能以为做了数据库加密就万事大吉。

### 1.3 选择保护方式的判断流程

```mermaid
flowchart TB
  D["要保存的值"] --> Q1{"以后需要<br/>还原读取吗?"}
  Q1 -->|"否 · 密码"| H["Argon2id<br/>单向散列"]
  Q1 -->|"是 · 个人信息"| E["AES-256-GCM<br/>信封加密"]
  E --> Q2{"需要完全<br/>匹配查询吗?"}
  Q2 -->|"是"| B["Blind Index<br/>HMAC-SHA-256 · 独立密钥"]
  Q2 -->|"否"| N["只存密文<br/>解密后再处理"]
  B --> R["解密候选行<br/>规范化后复核"]
```

## 2. 密码散列 — Argon2id 与 Spring Security 7

### 2.1 Argon2id 参数与 OWASP、RFC 9106 标准

Argon2 是 2015 年 Password Hashing Competition 的冠军，其中 Argon2id 是兼顾侧信道攻击和 GPU 攻击的变体。参数有三个：内存 `m`（KiB）、迭代次数 `t`、并行度 `p`。提高 `p` 并不会让内存翻倍，也不像迭代次数那样直接增加成本；要根据服务器实际能承担的内存和时间做基准测试。OWASP 建议每次散列控制在 1 秒以内。

OWASP Password Storage Cheat Sheet 给出的 Argon2id 最低配置如下。五种组合防护强度相同，只是 CPU 和内存的取舍不同。

| 内存 m | 迭代 t | 并行 p | 备注 |
|---|---|---|---|
| 47,104 KiB（46 MiB） | 1 | 1 | 不要用于 Argon2i |
| 19,456 KiB（19 MiB） | 2 | 1 | 不要用于 Argon2i · 默认推荐 |
| 12,288 KiB（12 MiB） | 3 | 1 | CPU 占比稍高 |
| 9,216 KiB（9 MiB） | 4 | 1 | |
| 7,168 KiB（7 MiB） | 5 | 1 | 内存占用最小 |

RFC 9106 §4 的建议更重：第一推荐是 `m=2^21`（2 GiB）、`t=1`、`p=4`、128 位盐、256 位标签；第二推荐是 `m=2^16`（64 MiB）、`t=3`、`p=4`。这是通用建议，Web 登录服务器每个请求花 2 GiB 并不现实。实战中把 OWASP 最低值当作**下限**，在 19~64 MiB 之间实测登录延迟和服务器内存再逐步调高更现实。

和其他算法对比，选择标准更清楚。

| 算法 | OWASP 最低配置 | 优点 | 注意 |
|---|---|---|---|
| Argon2id | 19 MiB, t=2, p=1（或上述五种） | 内存硬，当前首选 | 需要调参、占内存大 |
| scrypt | N=2^17, r=8, p=1（128 MiB） | 没有 Argon2id 时的次选 | 内存需求大 |
| bcrypt | cost ≥ 10 | 兼容老系统 | **输入 72 字节上限**，已属遗留 |
| PBKDF2-HMAC-SHA-256 | 600,000 次 | 满足 FIPS-140 要求 | 相对不耐 GPU 攻击 |

- **bcrypt 的 72 字节上限**会截断长口令和多字节字符。OWASP 只把它留给遗留系统，并明确写出 72 字节限制。
- **PBKDF2** 是受 FIPS-140 约束时的选择，OWASP 标准是 600,000 次。Spring Security 的 `Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8()` 默认是 SHA-256 310,000 次，低于 OWASP。
- **Pepper** 是在盐之上再用应用密钥做一次 HMAC 的纵深防御。它必须和数据库分开存放在 KMS 或 Secrets Manager 才有意义，单独并不能提供额外安全保障。更换 pepper 需要知道用户密码，实际结果就是强制全员重置密码。

### 2.2 并发登录的内存账与登录接口保护

Argon2id 的成本不只是 CPU，还有**内存带宽**。验证请求一拥而上会把服务器内存吃光。

- 19 MiB 配置下 50 个并发验证约占 **950 MiB**
- 64 MiB 配置下 50 个并发验证约占 **3.1 GiB**
- 参数调得越高，同样的攻击面越容易变成登录 DoS

因此登录接口必须有并发验证上限和限流。Spring 里可以用 `Semaphore` 或 Resilience4j Bulkhead 限制每个实例的并发验证数，等待时间过长就快速拒绝。即使开了虚拟线程，Argon2 验证仍然是内存密集型工作，不要让无上限的请求都去执行。按 IP、账号限流，失败延迟和账号锁定策略可以直接套用 [API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/) 里的模式。

### 2.3 Spring Security 7 — `Argon2PasswordEncoder` 默认值的陷阱

看 Spring Security 7 `Argon2PasswordEncoder` 的 Javadoc，有两处必须立刻确认。

第一，`defaultsForSpringSecurity_v5_8()` 是**16 字节盐、32 字节散列、并行度 1、内存 `1 << 14`（16,384 KiB = 16 MiB）、2 次迭代**。它比 OWASP 最低的 19 MiB（19,456 KiB）更小。还要记住构造方法 `(saltLength, hashLength, parallelism, memory, iterations)` 的第四个参数单位是 **KiB**。

第二，默认的 `PasswordEncoderFactories.createDelegatingPasswordEncoder()` 映射中，`argon2` 指向旧的 `defaultsForSpringSecurity_v5_2()`（内存 `1 << 12` = 4 MiB、3 次），`argon2@SpringSecurity_v5_8` 才是 16 MiB，而新密码编码默认仍然是 `bcrypt`。直接使用默认工厂，可能出现“以为在用 Argon2，实际用 bcrypt 编码或只有 4 MiB Argon2”的情况。

另外，正如 Javadoc 所警告的，Spring Security 的 Argon2 实现基于 **Bouncy Castle**，无法像破解者那样充分利用并行化和 SIMD 优化，防御方与攻击方之间存在不对称。需要用本地基准测试来确定参数。

```java
@Bean
PasswordEncoder passwordEncoder() {
    // OWASP 最低配置：19 MiB, t=2, p=1
    // 构造参数顺序：saltLength, hashLength, parallelism, memory(KiB), iterations
    PasswordEncoder argon2 = new Argon2PasswordEncoder(16, 32, 1, 19_456, 2);

    Map<String, PasswordEncoder> encoders = Map.of(
        "argon2", argon2,
        "bcrypt", new BCryptPasswordEncoder(12),
        "pbkdf2@SpringSecurity_v5_8", new Pbkdf2PasswordEncoder(
            "", 16, 600_000,
            Pbkdf2PasswordEncoder.SecretKeyFactoryAlgorithm.PBKDF2WithHmacSHA256)
    );
    // 新散列用 argon2，旧的 {bcrypt}、{pbkdf2@...} 交给对应编码器验证
    return new DelegatingPasswordEncoder("argon2", encoders);
}
```

`DelegatingPasswordEncoder` 通过在散列前加 `{argon2}`、`{bcrypt}` 这样的 `{id}` 前缀来选择算法。参数（`$argon2id$v=19$m=19456,t=2,p=1$...`）也保存在散列里，所以以后提高参数仍能验证旧散列。没有 `{id}` 的遗留散列找不到映射会抛 `IllegalArgumentException`，上线前要么用 SQL 补前缀，要么用 `setDefaultPasswordEncoderForMatches()` 指定默认匹配器。

```sql
-- 给没有前缀的旧 bcrypt 散列补上 {bcrypt}，让 DelegatingPasswordEncoder 能读取
UPDATE users
SET password_hash = '{bcrypt}' || password_hash
WHERE left(password_hash, 1) <> '{';
```

提高参数后，在登录成功时自动重新散列。`upgradeEncoding()` 在存储散列弱于当前编码器配置时返回 `true`。

```java
public boolean login(String rawPassword, User user) {
    if (!passwordEncoder.matches(rawPassword, user.passwordHash())) {
        return false;
    }
    if (passwordEncoder.upgradeEncoding(user.passwordHash())) {
        userRepository.updatePasswordHash(user.id(), passwordEncoder.encode(rawPassword));
    }
    return true;
}
```

```mermaid
sequenceDiagram
  participant C as 客户端
  participant A as 登录 API
  participant S as 并发验证限制
  participant P as PasswordEncoder
  participant DB as users
  C->>A: 邮箱和密码
  A->>S: 信号量 acquire
  S->>P: matches(raw, stored)
  P-->>S: 是否一致
  S-->>A: release
  A->>P: upgradeEncoding(stored)
  P-->>A: true 或 false
  alt 参数偏低
    A->>P: encode(raw)
    A->>DB: 保存新散列
  end
  A-->>C: 下发会话 Cookie
```

### 2.4 Pepper 与走向无密码认证

如果用 pepper，**后处理（post-hashing）**更简单：把 Argon2id 生成的散列字符串再用 KMS HMAC 密钥或 Secrets Manager 密钥做一次 HMAC-SHA-256 后保存，验证时重复同样计算。应用不需要密码明文，数据库里也只留 HMAC 结果。但 pepper 一旦泄露就要全员重置密码，和数据库放在一起则毫无意义。想不重启就重新加载密钥，可参考 [Spring AWS Secrets Manager 无需重启重新加载](/zh/posts/spring-aws-secrets-manager-reload/)。

长期来看，彻底去掉密码、转向 [Passkeys 与 WebAuthn 实战设计](/zh/posts/passkeys-webauthn-spring-security-design/) 是最强方案。但过渡期仍然需要密码散列设计，认证整体的令牌与会话设计也要和 [OAuth 2.0、OIDC、PKCE 与 BFF 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/)、[JWT 与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/) 对齐。

## 3. 信封加密 — AES-256-GCM 与 KMS

### 3.1 两层密钥：DEK 与 KEK

信封加密把直接加密数据的 **DEK（Data Encryption Key）**和包裹 DEK 的 **KEK（Key Encryption Key）**分开。

- **KEK**：AWS KMS 客户托管对称密钥。密钥材料位于 FIPS 140-3 Level 3 HSM 中，未经加密不会离开 KMS。
- **DEK**：256 位随机密钥。每行（或每个租户、主体）新生成一个，可以在本地用 `SecureRandom` 生成，也可以从 KMS `GenerateDataKey` 获取。数据用 DEK 做 AES-256-GCM 加密，DEK 用 KMS `Encrypt` 包裹成 `wrapped DEK`，和密文一起保存。
- **为什么分两层**：KMS `Encrypt` 只能接收 4 KB 明文，而且每行调一次 KMS 既费钱又占配额。用 DEK 后，KMS 只负责包装和解包，数据加密在本地完成。只要 KMS 密钥不泄露，数据库里就只有 `wrapped DEK` 和密文。

还要坚持密钥分离：KEK、DEK 和 Blind Index 的 HMAC 密钥必须是三把不同的密钥。一把泄露不至于让其他保护一起失效。

### 3.2 AES-256-GCM：nonce、标签、AAD

AES-256-GCM 是同时提供机密性和完整性的 AEAD 模式。实现有三条规则。

- **96 位（12 字节）随机 nonce**：NIST SP 800-38D 推荐 96 位 IV。同一密钥下重复使用 nonce 会同时破坏机密性和真实性。对于随机 96 位 nonce，NIST SP 800-38D §8.3 将每个密钥的总调用次数限制在 **2^32 次以内**。每行新建 DEK，一个密钥只加密几个字段，余量很大。采用确定性构造（固定字段 + 计数器）则没有这个上限。
- **128 位认证标签**：Java 用 `GCMParameterSpec(128, nonce)` 指定。标签不匹配会抛 `AEADBadTagException`，绝不能返回明文。
- **AAD（Associated Data）**：不加密，但参与认证标签计算。把 `table + column + row_id + tenant_id` 绑在一起，攻击者把另一行的密文复制过来也会因标签不匹配而解密失败。

KMS 侧还有一层绑定。KMS `Encrypt`、`Decrypt` 的 **EncryptionContext** 是 KMS 校验完整性的键值对，加密与解密时必须相同。它不是秘密，会记录在 CloudTrail 里，所以放租户 ID、用途（`purpose=profile-dek`）这类对审计有用的值。AES-GCM 的 AAD 绑定行与列，KMS EncryptionContext 绑定租户与用途，构成两层防御。

### 3.3 PostgreSQL 模式

每列存密文和 nonce，每行包装一个 DEK 的最小模式。

```sql
CREATE TABLE customer_profiles (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL,

  -- 用于完全匹配查询的 Blind Index（规范化后的 HMAC-SHA-256，截断为 16 字节）
  email_bidx        bytea NOT NULL,
  phone_bidx        bytea,

  -- 每列 AES-256-GCM 密文 + 96 位 nonce
  name_ct           bytea NOT NULL,
  name_nonce        bytea NOT NULL CHECK (octet_length(name_nonce) = 12),
  phone_ct          bytea,
  phone_nonce       bytea CHECK (phone_nonce IS NULL OR octet_length(phone_nonce) = 12),

  -- 用 KEK 包装的行 DEK 与密钥标识
  wrapped_dek       bytea NOT NULL,
  kek_key_id        text NOT NULL,
  key_version       smallint NOT NULL DEFAULT 1,
  blind_key_version smallint NOT NULL DEFAULT 1,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX customer_profiles_email_bidx_idx
  ON customer_profiles (tenant_id, email_bidx);

CREATE INDEX customer_profiles_phone_bidx_idx
  ON customer_profiles (tenant_id, phone_bidx)
  WHERE phone_bidx IS NOT NULL;
```

- `uuidv7()` 是 PostgreSQL 18 的内置函数。更老的版本或需要应用生成 ID 时，用 [分布式 ID 生成实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/) 里的 UUIDv7 实现。**行 ID 参与 AAD，所以加密前必须确定 ID。**
- `kek_key_id` 和 `key_version` 是后续重新包装、重加密批处理判断进度的依据。
- 不要给 `email_bidx` 建唯一索引。截断后的 Blind Index 可能碰撞，两个碰撞用户可能持有不同的合法值。查询后要靠解密和复核过滤。
- 表很大时，按 [PostgreSQL 分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/) 和保留期分区一起设计；加列、切列遵循 [零停机模式迁移实战设计](/zh/posts/zero-downtime-schema-migration/) 的 Expand-Contract 流程。

### 3.4 Java 实现 — AES-GCM 加密与 KMS 包装

```java
public final class ProfileCrypto {
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final SecureRandom random = new SecureRandom();
    private final KmsClient kms;
    private final String kekId;

    public record Sealed(byte[] ciphertext, byte[] nonce, byte[] wrappedDek) {}

    public Sealed seal(String table, String column, UUID rowId, UUID tenantId, byte[] plaintext) {
        byte[] dek = new byte[32];
        random.nextBytes(dek);
        try {
            byte[] nonce = new byte[NONCE_BYTES];
            random.nextBytes(nonce);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            byte[] ct = cipher.doFinal(plaintext);

            EncryptRequest wrap = EncryptRequest.builder()
                .keyId(kekId)
                .plaintext(SdkBytes.fromByteArray(dek))
                .encryptionContext(Map.of(
                    "purpose", "profile-dek",
                    "tenant", tenantId.toString()))
                .build();
            byte[] wrapped = kms.encrypt(wrap).ciphertextBlob().asByteArray();
            return new Sealed(ct, nonce, wrapped);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    public byte[] open(String table, String column, UUID rowId, UUID tenantId,
                       byte[] ciphertext, byte[] nonce, byte[] wrappedDek)
            throws GeneralSecurityException {
        DecryptRequest unwrap = DecryptRequest.builder()
            .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
            .encryptionContext(Map.of(
                "purpose", "profile-dek",
                "tenant", tenantId.toString()))
            .build();
        byte[] dek = kms.decrypt(unwrap).plaintext().asByteArray();
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            return cipher.doFinal(ciphertext);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    private static byte[] aad(String table, String column, UUID rowId, UUID tenantId) {
        return ("v1|" + table + "|" + column + "|" + rowId + "|" + tenantId)
                .getBytes(StandardCharsets.UTF_8);
    }
}
```

- AAD 开头的 `v1|` 是 AAD 模式版本。以后改变绑定字段时递增版本，以区分新旧行。
- `finally` 里把 DEK 字节数组清零。它不能抹掉 JVM 里的所有副本，但能避免长时间持有引用。
- 也可以用 `GenerateDataKey` 一次拿到 DEK 明文与密文，代替 KMS `Encrypt`。无论哪种，包装和解包时的 `EncryptionContext` 必须一致。

```mermaid
flowchart TB
  K["KMS KEK<br/>不离开 HSM"] --> W["KMS Encrypt<br/>绑定 EncryptionContext"]
  P["明文<br/>姓名 · 电话"] --> G["AES-256-GCM<br/>DEK · 96 位 nonce · AAD"]
  DEK["生成 DEK<br/>256 位 · 每行"] --> G
  DEK --> W
  G --> CT["密文 + 128 位标签"]
  W --> WDEK["wrapped DEK"]
  CT --> DB[("customer_profiles<br/>密文 · nonce · wrapped DEK")]
  WDEK --> DB
  DB --> U["KMS Decrypt<br/>相同 EncryptionContext"]
  K --> U
  U --> D2["还原 DEK"]
  D2 --> O["AES-GCM 解密<br/>AAD 不符则失败"]
  O --> P2["明文"]
```

### 3.5 密文调包（ciphertext swapping）与 AAD

没有 AAD 时，有数据库写权限的攻击者（或有 bug 的批处理）可以**把另一行的密文和 nonce 原样搬过来**。把受害者的 `phone_ct`、`phone_nonce` 复制到攻击者自己的行，服务器会正常解密并显示受害者的电话号码。加密本身没坏，但访问控制崩塌了。

把 `table|column|row_id|tenant_id` 绑进 AAD，这份副本就会因认证标签不匹配抛 `AEADBadTagException`。即使连 `wrapped_dek` 一起复制，KMS EncryptionContext 里的 `tenant` 不同，KMS `Decrypt` 也会失败。两层都要有，才能挡住“密文是真的但放错了位置”。

另外，不要把明文个人数据放进 `encryptionContext` 或 AAD。EncryptionContext 会原样写入 CloudTrail。日志和异常信息里也不要留下解密后的值或 DEK。

## 4. KMS 密钥轮换 — 自动轮换不是重加密

### 4.1 AWS KMS 自动轮换的真实行为

AWS KMS 文档对自动轮换的范围写得很清楚。

- **默认周期 365 天**；在客户托管密钥上，`RotationPeriodInDays` 可以设为 **90~2,560 天**。条件键 `kms:RotationPeriodInDays` 可以限制允许范围。
- 自动轮换只支持**由 AWS KMS 生成密钥材料（`AWS_KMS` origin）的对称加密客户托管密钥**。非对称密钥、HMAC 密钥、导入密钥材料（`EXTERNAL` origin）、自定义密钥存储里的密钥都不在自动轮换范围内，只能通过新建密钥手动轮换。按需轮换支持 `AWS_KMS` 和 `EXTERNAL` origin 的对称密钥。
- 轮换后密钥 ID、ARN、策略、权限都不变。KMS 保留旧密钥材料，解密时**自动选择加密该密文所用的那份材料**。应用代码无需改动。
- 但文档最核心的一句是：**“Key rotation has no effect on the data that the KMS key protects. It does not rotate the data keys that the KMS key generated or re-encrypt any data protected by the KMS key.”** 自动轮换既不动 KMS 密钥生成的 DEK，也不动用它加密的数据，**也不能减轻数据密钥泄露的影响**。

| 操作 | 变化的内容 | KMS 调用 | 成本 | 何时使用 |
|---|---|---|---|---|
| 同一 KMS 密钥自动轮换 | 仅 KEK 密钥材料（密钥 ID 不变） | 无 | 轮换月费（前两次收费） | 定期合规、最佳实践 |
| 换新 KEK 密钥重新包装 | `wrapped_dek`、`kek_key_id` | 每行 `ReEncrypt` | O(行数) | 换密钥、疑似泄露、迁移区域或账号 |
| 全量重加密 | DEK、nonce、密文、版本 | 每行包装 | O(行数)、批处理负载 | 疑似 DEK 暴露、策略变更、crypto-shredding |

### 4.2 把两种轮换工作分开

**① KEK 轮换与 DEK 重新包装。** 同一 KMS 密钥的自动轮换由 KMS 透明处理，不需要重新包装。但要迁移到新的 KMS 密钥（手动替换、账号或区域迁移、怀疑密钥泄露）或改变 EncryptionContext 时，就必须把存的 `wrapped_dek` 用新 KEK 重新包一遍。此时不需要解密再加密数据：KMS `ReEncrypt` 会在 KMS 内部一次完成源密钥解密与目标密钥加密，**明文 DEK 不会回到应用**。需要 `kms:ReEncryptFrom` 和 `kms:ReEncryptTo` 权限，并可以指定新的目标 EncryptionContext。

**② 全量重加密（full re-encryption）。** 当**DEK 本身**可能暴露、策略要求 DEK 寿命更短，或要更换 AAD 模式、租户密钥结构时，必须用新 DEK 和新 nonce 把数据重新加密。这是逐行重做密文的批处理，要做到幂等、可恢复。

读取时顺便重加密的**惰性迁移**看起来很诱人，但要小心：可能在只读副本上执行而其他副本看不到；从不被读取的冷数据永远迁不过去；读路径还要背上写负载和锁竞争。迁移应交给单独的批处理，并用进度和校验查询确认。前面 [Event Sourcing 与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/) 讨论过 crypto-shredding 和主体级密钥：如果目标是应对删除请求，按主体设置 DEK、销毁其 `wrapped_dek` 往往比重加密更简单。

### 4.3 重新包装与重加密流程和 SQL

重新包装按 Keyset（游标）分页处理，每行用 **CAS（compare-and-swap）**更新。任务中途崩溃或跑两遍也不会重复更新同一行。

```sql
-- 按 Keyset 顺序读取还没迁到新 KEK 的行
SELECT id, tenant_id, wrapped_dek, kek_key_id
FROM customer_profiles
WHERE kek_key_id = :old_kek_id
  AND id > :last_id
ORDER BY id
LIMIT 500;

-- 有条件地写回 ReEncrypt 结果
UPDATE customer_profiles
SET wrapped_dek = :new_wrapped_dek,
    kek_key_id  = :new_kek_id,
    updated_at  = now()
WHERE id = :id
  AND kek_key_id = :old_kek_id;
```

```java
ReEncryptResponse res = kms.reEncrypt(ReEncryptRequest.builder()
    .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
    .sourceKeyId(oldKekArn)
    .sourceEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .destinationKeyId(newKekArn)
    .destinationEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .build());
byte[] newWrappedDek = res.ciphertextBlob().asByteArray();
```

全量重加密用同样的 Keyset 方式读 `WHERE key_version < :target_version` 的行：用旧 DEK 解密，用新 DEK 和新 nonce 加密，再以 `WHERE id = :id AND key_version = :old_version` 条件更新。把最后处理的 `id` 记为检查点，并用指标观察已转换行数、失败数和剩余行数。切换到新 AAD 版本时，一行的所有加密列要一起迁到同一版本。

旧密钥不要急着删。确认旧 `wrapped_dek` 全部消失，备份、快照、PITR 保留期也已过，再安排 KMS 密钥删除。KMS 删除等待期为 7~30 天（默认 30 天），一旦删除，用该密钥包装的 DEK 永远无法解密。

### 4.4 数据密钥缓存 — AWS Encryption SDK Caching CMM

每行调用 KMS 在成本和每秒请求配额上都是负担。AWS Encryption SDK 的 **Caching CMM** 把数据密钥放在本地缓存复用，但必须设置阈值。

- **最大存活时间（maxAge）**：必填，没有默认值。设得短一些，以便及时反映密钥轮换和策略变化。
- **最大消息数（maxMessages）**：1~2^32，默认 2^32。
- **最大字节数（maxBytes）**：0~2^63−1，默认 2^63−1。

每次调用都会检查这些阈值，任一项超限就淘汰该条目并重新获取密钥。文档建议只做满足成本和性能目标的最小缓存。大小未知的流式数据不要缓存；Java SDK 3.x 的 Caching CMM 只支持遗留的主密钥提供者接口，使用现代 keyring 时应考虑 **AWS KMS Hierarchical keyring** 等替代方案。

```mermaid
flowchart TB
  R["需要轮换"] --> Q{"哪种轮换?"}
  Q -->|"同一 KMS 密钥<br/>自动轮换"| A1["KMS 只更换密钥材料<br/>原 wrapped DEK 继续可用<br/>无需额外操作"]
  Q -->|"迁移到新 KEK 密钥"| A2["用 ReEncrypt 重新包装 DEK<br/>· O(行数)"]
  A2 --> Q2{"数据也要<br/>重加密?"}
  Q2 -->|"否"| DONE["完成<br/>保留旧密钥"]
  Q2 -->|"是 · 疑似 DEK 暴露"| A3["用新 DEK 批量重加密<br/>Keyset 分页 · CAS · 可恢复"]
  A3 --> DONE2["校验后废弃旧密钥<br/>确认备份保留期"]
```

## 5. Blind Index — 用加密值做完全匹配查询

### 5.1 为什么不能拿普通散列当索引

电话号码、邮箱、身份证号这类取值空间很小的字段，**用无密钥散列（SHA-256 之类）建索引，几分钟内就能靠穷举还原原文**。韩国手机号以 010 开头、后面只有 8 位左右，再知道常见邮箱域名，搜索空间更小。加盐会让相同值得到不同散列，就无法当查询索引。

答案是**用独立密钥计算的确定性 HMAC-SHA-256**。没有密钥攻击者算不出候选；相同输入永远得到相同输出，可以支持等值比较（`=`、`IN`）查询。

- **密钥要独立。** 为 Blind Index 单独创建 KMS HMAC 密钥（只支持 `GenerateMac`、`VerifyMac`），或者用放在 Secrets Manager 里的应用密钥。KMS HMAC 密钥的材料不离开 KMS，消息最大 4,096 字节，**不支持自动轮换**（也没有按需轮换）。应用侧密钥省掉了 KMS 调用，但暴露面更大。
- **不要复用 DEK、KEK。** 一把密钥泄露时，密文和索引不应同时失效。
- **按租户使用不同密钥**，攻击者就无法跨租户比较相同值的索引，能减少关联攻击。

### 5.2 先做规范化

Blind Index 要针对**规范化后的值**计算。“张三 ”和“张三”、“010-1234-5678”和“+82 10 1234 5678”、“User@Example.com”和“user@example.com”如果得到不同索引，查询就会失败。写入和查询必须走同一个规范化函数；规则改变就要重建全部索引，所以最好同时保存 `norm_version`。

```java
public static String normalizeEmail(String raw) {
    return Normalizer.normalize(raw.trim(), Normalizer.Form.NFKC)
                     .toLowerCase(Locale.ROOT);
}

public byte[] blindIndex(String hmacKeyId, String normalized) {
    GenerateMacRequest req = GenerateMacRequest.builder()
        .keyId(hmacKeyId)
        .macAlgorithm(MacAlgorithmSpec.HMAC_SHA_256)
        .message(SdkBytes.fromByteArray(normalized.getBytes(StandardCharsets.UTF_8)))
        .build();
    byte[] full = kms.generateMac(req).mac().asByteArray(); // 32 字节
    return Arrays.copyOf(full, 16);                         // 截断为 128 位
}
```

- 电话号码先用库（如 libphonenumber）转成 **E.164** 再做 HMAC。自己写“只留数字”的正则在区号和前导 0 上很容易出错。
- 姓名这类写法多样的字段规范化规则容易不一致，最好不要建 Blind Index，而用邮箱、会员号等其他键查询。

查询时先用索引缩小候选，再**解密原文、规范化并重新比较**。

```sql
SELECT id, email_ct, email_nonce, wrapped_dek, kek_key_id, tenant_id
FROM customer_profiles
WHERE tenant_id = :tenant_id
  AND email_bidx = :bidx;
```

### 5.3 截断与频率分析 — 截断不是万能药

把 Blind Index 截断到 16 字节（128 位）可以节省空间和索引体积，也会带来少量偶然碰撞，让频率分布稍微模糊一点。但**截断并不是频率分析的根本对策**。拿到整个数据库的攻击者仍然能看索引值的出现频率，猜“出现最多的应该是 010-0000-0000”。刻意增加碰撞只会带来噪声，同时降低精度、增加解密复核的成本。

真正能减少频率分析的手段有：

- **按租户使用 HMAC 密钥**：无法跨租户汇总相同值的分布。
- **尽量减少索引字段**：只有真正经常做完全匹配查询的字段才建 Blind Index。
- **分离密文与索引的访问**：索引和密文放在不同表、不同权限下，泄露一边也不会立刻关联起来。
- **分布集中的字段**：像电话号码这样分布集中的字段，干脆不存值或做令牌化更安全。

| Blind Index 能做 | 不能做 |
|---|---|
| `=`、`IN` 的完全匹配查询 | 范围（`BETWEEN`）、大小比较、排序 |
| 与租户等条件组合 | `LIKE '010%'` 之类前缀或模糊匹配 |
| 截断后缩小候选，再解密复核 | 隐藏分组计数与统计信息 |

### 5.4 Blind Index 密钥轮换与重建

更换 Blind Index 密钥要重算整个索引。无法从旧索引推出新索引，只能**解密、规范化原文后重新做 HMAC**。HMAC 密钥也不会离开 KMS。因此最好和重加密任务一起规划。

1. 新建 HMAC KMS 密钥，提升 `blind_key_version`。
2. 新增列（`email_bidx_v2`），写入路径对两列**双写**。
3. 按 Keyset 批量读取旧行：解密 → 规范化 → 新 HMAC → 更新。
4. 把读切到新列并验证，再清理旧列和旧密钥。

KMS HMAC 密钥同样没有自动轮换，所以要把这套流程写进文档并定期执行。任务需要解密，要给批处理角色单独授权，并且不要在日志里留下明文。

## 6. 运维、故障应对与检查清单

### 6.1 权限与可观测性

- **最小权限**：应用角色只给 KEK 的 `kms:Encrypt`、`kms:Decrypt` 和 Blind Index 密钥的 `kms:GenerateMac`。`kms:ReEncryptFrom`、`kms:ReEncryptTo` 只给轮换任务角色，`kms:ScheduleKeyDeletion` 和策略修改留给运维。可以用 `kms:EncryptionContext:tenant` 等条件键按租户限制。
- **审计**：通过 CloudTrail 的 KMS 事件（`Decrypt`、`Encrypt`、`GenerateMac`、`ReEncrypt`）追踪谁在什么时候访问了哪把密钥。EncryptionContext 会进日志，明文数据和 DEK 不会。
- **可用性**：KMS 不可用时**绝不回退到明文**。解密失败就返回失败；如果缓存 DEK，要限制存活时间。KMS 限流用带抖动的重试和批处理吸收。
- **删除与 crypto-shredding**：KMS 密钥删除等待 7~30 天后永久生效。处理删除请求时可以销毁 `wrapped_dek` 让数据无法读取，但也要处理**备份、快照、PITR 里残留的 `wrapped_dek` 以及 KMS 密钥历史**。保留策略要与 [PostgreSQL 备份、PITR 与灾难恢复实战设计](/zh/posts/postgresql-backup-pitr-dr-design/) 对齐。

### 6.2 故障应对表

| 症状 | 先看什么 | 应对 |
|---|---|---|
| 登录变慢、CPU 飙升 | Argon2 并发验证数、内存带宽、限流 | 收紧信号量与限流，重新基准测试参数 |
| `AEADBadTagException` | AAD 变化（行移动、模式变更）、nonce、密钥版本 | 检查 AAD 构造与迁移，核对恢复流程 |
| KMS `ThrottlingException` | 是否每行包装调用，有无缓存或批处理 | 使用 Caching CMM、批处理、申请提高配额、带抖动重试 |
| KMS `DisabledException`、`KMSInvalidStateException` | 密钥被禁用或已安排删除 | 重新启用或取消删除，确认备份恢复路径 |
| Blind Index 查不到 | 规范化版本、密钥版本、截断碰撞 | 检查 `norm_version`、`blind_key_version`，重建索引 |
| 老账号登录失败 | 缺少 `{id}` 前缀、映射遗漏 | 迁移前缀，设置 `setDefaultPasswordEncoderForMatches()` |
| 重加密批处理停住 | 检查点、CAS 冲突、KMS 配额 | 从最后的 `id` 恢复，用指标看剩余行数 |

### 6.3 检查清单（12 项）

- [ ] 密码只用 Argon2id（或 scrypt、bcrypt、PBKDF2）保存，不用可逆加密。
- [ ] 显式设置 Argon2id 参数不低于 OWASP 最低标准（19 MiB、t=2、p=1），不依赖 Spring Security 默认的 16 MiB。
- [ ] 登录接口有并发验证上限（信号量、限流）、失败延迟和锁定策略。
- [ ] 明确 `DelegatingPasswordEncoder` 的默认编码方式，并有处理没有 `{id}` 的遗留散列的迁移方案。
- [ ] 通过 `upgradeEncoding()` 在登录成功时自动按新参数重新散列。
- [ ] 个人信息用 AES-256-GCM 信封加密保存，nonce 为随机 96 位，密钥和 nonce 都不复用。
- [ ] AAD 绑定 table、column、row_id、tenant_id 防止密文调包，KMS EncryptionContext 也绑定用途与租户。
- [ ] KEK、DEK 和 Blind Index 的 HMAC 密钥是三把不同的密钥。
- [ ] 理解 KMS 自动轮换不会重加密已有 DEK 和数据，并分别设计了 KEK 重新包装与全量重加密流程。
- [ ] 轮换任务用幂等、可恢复的 Keyset 批处理和 CAS 更新实现，有进度指标和校验查询。
- [ ] Blind Index 由规范化后的 HMAC-SHA-256 生成，查询结果解密复核，不用于范围、排序、LIKE 查询。
- [ ] 记录了 KMS 密钥禁用、删除、权限收缩、备份保留与 crypto-shredding 流程，解密失败时不回退到明文。

### 6.4 相关文章

- 走向无密码认证：[Passkeys 与 WebAuthn 实战设计](/zh/posts/passkeys-webauthn-spring-security-design/)
- 登录与令牌认证整体设计：[OAuth 2.0、OIDC、PKCE 与 BFF 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/) · [JWT 与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/)
- 删除请求与 crypto-shredding：[Event Sourcing 与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/)
- Pepper 与密钥热加载：[Spring AWS Secrets Manager 无需重启重新加载](/zh/posts/spring-aws-secrets-manager-reload/)
- 标识符与 UUIDv7 主键：[分布式 ID 生成实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- 模式迁移与备份：[零停机模式迁移实战设计](/zh/posts/zero-downtime-schema-migration/) · [PostgreSQL 备份、PITR 与灾难恢复实战设计](/zh/posts/postgresql-backup-pitr-dr-design/)
- 登录限流：[API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/)

密码散列和数据加密的成败取决于**运维规则**，而不只是算法。确定站在 OWASP 最低标准与 RFC 9106 之间的哪个位置，确认框架默认值低于自己的底线，用 AAD 把密文钉在它该在的位置，把 KMS 自动轮换和数据重加密当作两件不同的事，并让 Blind Index 只服务完全匹配——这样即使数据库泄露，密码和个人信息依然守得住。
