---
layout: post
title: "Kubernetes DNS与CoreDNS实战设计：ndots:5、conntrack冲突、NodeLocal DNSCache与JVM缓存"
summary: "从Pod的resolv.conf与ndots:5放大，到conntrack UDP竞争、glibc与musl差异、CoreDNS 1.15生产Corefile、NodeLocal DNSCache 1.27，再到JVM DNS缓存与Keep-Alive，一次讲清Kubernetes DNS实战设计。"
image: /img/og/kubernetes-dns-coredns-nodelocal-design-zh.png
image_alt: "Kubernetes DNS与CoreDNS实战设计：ndots:5、conntrack冲突、NodeLocal DNSCache与JVM缓存"
category: 开发
lang: zh
ref: kubernetes-dns-coredns-nodelocal-design
permalink: /zh/posts/kubernetes-dns-coredns-nodelocal-design/
---

<dl class="facts">
  <div><dt>CoreDNS</dt><dd>1.15.0</dd></div>
  <div><dt>NodeLocal DNS</dt><dd class="long">1.27.1</dd></div>
  <div><dt>默认 ndots</dt><dd>5</dd></div>
  <div><dt>JVM TTL 默认</dt><dd class="long">30<small>s</small></dd></div>
</dl>

在Kubernetes里调用一次外部API，请求会依次经过Pod内的名字解析库、节点上的conntrack、CoreDNS、上游DNS，最后还有JVM的地址缓存和HTTP连接池这五层。只要其中一层与其他层对不上，症状都很相似：“偶尔卡顿5秒”“滚动更新后流量还打到旧Pod”“换成Alpine后高峰期出现`EAI_AGAIN`”。这些故障会持续几秒到几十分钟。反过来，五层保持一致时，DNS就是普通的背景设施。

本文的基准版本是**CoreDNS 1.15.0**（2026-10-21）、**Kubernetes 1.38**（2026-12-16，其插件清单固定使用`coredns:v1.15.0`和`k8s-dns-node-cache:1.27.1`）、**NodeLocal DNSCache 1.27.1**镜像，以及**OpenJDK 25/26**（JDK 24移除Security Manager后的默认行为）。CoreDNS 1.15.0带来了DNS-over-QUIC上游（`quic://`）、`-log-format=json`结构化查询日志、上游无响应时的SERVFAIL缓存等改变运维行为的变更，以及基于Go 1.27.3的安全修复。NodeLocal DNSCache的仓库已迁到`kubernetes-sigs/node-local-dns`，标签已经到`1.27.2`，但镜像仓库里正式提升的最新镜像仍是`1.27.1`（见第5章）。

全文结构：第1章讲kubelet如何生成`/etc/resolv.conf`以及`ndots:5`如何放大查询；第2章讲conntrack UDP竞争和Linux内核的修复历程；第3章讲glibc与Alpine musl的差异；第4章讲CoreDNS 1.15的生产Corefile与指标；第5章讲NodeLocal DNSCache的原理与迁移现状；第6章讲JVM DNS缓存、Keep-Alive陷阱和12项检查清单。优雅终止顺序见[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)，超时与连接池见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，gRPC基于DNS的负载均衡见[gRPC生产实战](/zh/posts/grpc-production-design/)，限制DNS出口的网络策略见[Kubernetes NetworkPolicy与Cilium](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。

1. Pod的DNS查询路径与`ndots:5`放大 — kubelet生成的resolv.conf、搜索域放大、削减办法
2. conntrack UDP竞争与Linux内核变化 — 同一个5-tuple、4.7、4.19、5.6、5.10与诊断计数器
3. glibc与Alpine musl — 解析器选项、搜索域回退、search长度限制、TCP回退
4. CoreDNS v1.15生产Corefile设计 — 1.15变更、`forward`、`cache`、`kubernetes`与指标
5. NodeLocal DNSCache架构与迁移现状 — NOTRACK、`kube-dns-upstream`、1.27.x标签与镜像提升
6. JVM DNS缓存与Keep-Alive陷阱，以及12项实战检查清单

## 1. Pod的DNS查询路径与`ndots:5`放大

### 1.1 kubelet为每个Pod生成的`/etc/resolv.conf`

使用默认`dnsPolicy: ClusterFirst`（不写时的默认值）的Pod，kubelet会生成类似下面的文件：

```
nameserver 10.96.0.10
search default.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

- `nameserver`是名为`kube-dns`的Service的ClusterIP，也就是kubelet的`--cluster-dns`值，并不是某个CoreDNS Pod的IP。
- `search`依次是`<Pod所在命名空间>.svc.<cluster-domain>`、`svc.<cluster-domain>`、`<cluster-domain>`，后面再拼接节点`/etc/resolv.conf`里的搜索域。
- `options ndots:5`来自kubelet代码里的`defaultDNSOptions`，集群DNS的默认阈值就是5。

`dnsPolicy`与`dnsConfig`的合并规则在kubelet的`appendDNSConfig`和`mergeDNSOptions`里写得很清楚。

| 字段 | 合并方式 | 上限 |
|---|---|---|
| `dnsConfig.nameservers` | **追加在**策略生成列表的后面（去重） | 最多3个，超出部分被截掉 |
| `dnsConfig.searches` | **追加在**基础搜索列表后面（去重） | 最多32个、合计2,048字符。超过253字符的条目被丢弃；合计超过2,048字符时**从末尾**截断 |
| `dnsConfig.options` | 按名称覆盖——Pod给的值生效 | 写`ndots: "2"`即可替换节点默认的`ndots:5` |

当搜索列表超出限制时，kubelet会打警告日志，并给Pod记录Warning事件`DNSConfigForming`（“Search Line limits were exceeded, some search paths have been omitted…”）。追加在末尾的主机搜索域最先被截掉，这一点要记住。另外，`dnsConfig.options`里的`ndots`值必须是字符串而不是数字。

| `dnsPolicy` | nameserver | search | 使用场景 |
|---|---|---|---|
| `ClusterFirst`（默认） | 仅kube-dns ClusterIP | 集群搜索域 + 节点搜索域 | 普通Pod |
| `ClusterFirstWithHostNet` | 同上 | 同上 | `hostNetwork: true`的Pod |
| `Default` | 节点的resolv.conf | 节点的resolv.conf | 需要直接使用节点解析器时 |
| `None` | 仅`dnsConfig` | 仅`dnsConfig` | 需要自行安排搜索顺序时（1.4节） |

### 1.2 `ndots:5`如何把一次调用变成八次查询

`resolv.conf(5)`里的`ndots:n`含义是：名字中的点少于n个时，**先拼上各个搜索域尝试**；点达到n个及以上时，先按绝对名字尝试。默认值是1，而Kubernetes把它提到5，是为了让短服务名`order-service`或`order-service.default`经过几次尝试就能到达`order-service.default.svc.cluster.local`。

代价体现在外部域名上。`api.example.com`只有2个点，小于5。Pod解析器在同时发送A和AAAA查询时，会依次尝试：

| 顺序 | 查询名（A、AAAA各一次） | 应答方 | 结果 |
|---|---|---|---|
| 1 | `api.example.com.default.svc.cluster.local` | CoreDNS `kubernetes`插件（权威应答） | NXDOMAIN |
| 2 | `api.example.com.svc.cluster.local` | CoreDNS `kubernetes`插件（权威应答） | NXDOMAIN |
| 3 | `api.example.com.cluster.local` | CoreDNS `kubernetes`插件（权威应答） | NXDOMAIN |
| 4 | `api.example.com.` | CoreDNS `forward` → 上游DNS | 真实应答 |

一共**8次查询**（4个名字 × A和AAAA），其中前3个名字（6次查询）因为`cluster.local`是权威域而必然是NXDOMAIN。`s3.ap-northeast-2.amazonaws.com`（3个点）和`api.stripe.com`（2个点）同样会先走搜索路径。如果通过`dnsConfig.searches`塞进30个搜索域，就会放大到31个名字 × 2 = 62次查询（理论上限32个时是66次）。只有点达到5个及以上的名字（如`a.b.c.d.e.example.com`）才会直接走绝对查询。

有一个容易误解的地方：这6个NXDOMAIN都由CoreDNS的`kubernetes`插件在集群内以权威应答结束，**不会发往上游DNS**，因此不会增加外部DNS厂商的账单或公共解析器的限流压力。成本体现在CoreDNS的QPS和Pod的解析延迟上。如果Pod每秒查询外部域名数千次，这种放大就直接决定CoreDNS需要多少个副本和多少CPU。

### 1.3 完整查询路径

```mermaid
flowchart TB
  APP["应用程序<br/>getaddrinfo()"] --> RES["/etc/resolv.conf<br/>ndots:5 · 3个搜索域"]
  RES -->|"点数少于5"| SRCH["展开搜索域<br/>ns.svc.cluster.local → svc → cluster.local"]
  SRCH -->|"NXDOMAIN"| NEXT["尝试下一个候选"]
  NEXT --> SRCH
  SRCH -->|"名字命中"| DNS["kube-dns ClusterIP<br/>10.96.0.10:53"]
  RES -->|"点数5以上或FQDN"| DNS
  DNS --> KP["kube-proxy DNAT<br/>选择一个CoreDNS Pod"]
  KP --> CD["CoreDNS 1.15.0"]
  CD -->|"cluster.local · in-addr.arpa"| K8S["kubernetes插件<br/>Service · EndpointSlice · Pod"]
  CD -->|"其他域名"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["节点上游DNS"]
  UP --> EXT["外部权威服务器"]
```

### 1.4 削减办法 — FQDN、`ndots`与搜索列表

| 方法 | 写法 | 优点与注意点 |
|---|---|---|
| 末尾带点的FQDN | 保留最后的`.`：`api.example.com.` | 完全跳过搜索路径，最可靠。但HTTP `Host`和TLS SNI仍要用原名字，配置层若去掉末尾的点就失效 |
| 调低`ndots` | 在Pod的`dnsConfig.options`写`ndots: "2"` | 不改代码，kubelet会覆盖默认的5。0到1个点的名字（如`api`）仍会搜索；glibc在绝对查询返回NXDOMAIN后会回退到搜索列表，musl不会 |
| 搜索列表首位放`.` | K8s 1.34正式版（GA）的KEP-4427（RelaxedDNSSearchValidation）允许`searches`写`.`。由于条目是追加的，需要`dnsPolicy: None`并显式列出 | 外部名字总是先走绝对查询。nameserver和搜索列表要自己写，服务短名会被排到后面的候选 |
| `autopath @kubernetes` | CoreDNS插件，需要`pods verified` | 由服务端代做客户端重复的搜索。与NodeLocal DNSCache同用时源IP变成node-local-dns，无法生效（4.5节）；Pod IP被复用时可能判错命名空间，不支持Windows Pod，最终应答为NXDOMAIN时优化无效 |
| NodeLocal DNSCache | 第5章 | 去掉Pod→DNS这一跳的DNAT和conntrack，增加节点缓存。并不减少`ndots:5`本身的放大 |

`ndots`的写法示例：

```yaml
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
      - name: ndots
        value: "2"
```

`ndots: "2"`不会影响集群内名字。`order-service.default`（1个点）和`order-service`（0个点）都小于2，仍先走搜索列表并在第一个候选命中。而`api.example.com`（2个点）达到2，先发绝对查询，因为结果不是NXDOMAIN，就不会再回头尝试搜索列表。如果把`ndots`降到`"1"`，`order-service.default`（1个点）也会被先当作绝对名字而失败，所以使用`service.namespace`简写的团队通常以2为安全下限。外部调用较多的Pod应同时使用这一行和FQDN，并确认不会叠加第3章的musl限制；镜像选择标准见[Spring Boot Docker镜像优化](/zh/posts/spring-boot-docker-image-optimization/)。

## 2. conntrack UDP竞争与Linux内核变化

### 2.1 同一个5-tuple的两个查询被发往不同的CoreDNS

解析一个名字时，glibc和musl都会**同时**发出A和AAAA查询。glibc从2.9起默认并行（`single-request`选项可关闭），两个查询使用**同一个UDP套接字**。也就是说，源IP、源端口、目的地址（ClusterIP）、目的端口53和协议UDP全都相同。

kube-proxy的iptables模式会用随机规则（`-m statistic --mode random --probability …`）把发往ClusterIP:53的连接DNAT到某个CoreDNS端点。两个尚未在conntrack中确认的报文分别独立经过这条规则，于是A查询可能落到CoreDNS Pod A，AAAA查询落到Pod B。这样两条conntrack条目的原始方向元组相同，只有应答方向元组不同。

按时间顺序画出来是这样：

```mermaid
sequenceDiagram
    participant Pod as Pod解析器
    participant KP as kube-proxy DNAT
    participant CT as nf_conntrack
    participant A as CoreDNS Pod A
    participant B as CoreDNS Pod B
    Pod->>KP: A查询 api.example.com 同一套接字同一5-tuple
    KP->>CT: 创建未确认条目1 再DNAT到A
    Pod->>KP: AAAA查询 同一套接字同一5-tuple
    KP->>CT: 创建未确认条目2 再DNAT到B
    CT-->>CT: 条目1的confirm成功
    CT-->>CT: 条目2的confirm冲突 5.6以前直接丢弃
    A-->>Pod: A应答到达
    Pod->>Pod: 等待AAAA应答 5秒超时后重发
    Note over CT: 5.6以上用clash_resolve吸收 仅保留应答方向1秒
```

conntrack在第一个报文经过`NF_IP_PRI_CONNTRACK`（-200）时创建未确认条目，在-100处应用DNAT，直到最后一个钩子`__nf_conntrack_confirm()`才把条目写入哈希表。两个报文几乎同时到达确认点时，其中一个发现冲突并调用`nf_ct_resolve_clash()`。如果报文被丢弃，客户端就要等满`timeout`（glibc默认5秒）再重发。长期流传的“Kubernetes DNS动不动卡5秒”的真正原因就是这个竞争。

### 2.2 内核从何时开始解决冲突

| 内核 | 变更 | 效果 |
|---|---|---|
| 4.7 | 无NAT时相同元组的冲突合并到已有条目 | 无DNAT的路径 |
| 4.19 | 连DNAT结果都相同的冲突也合并 | 两个报文去了同一个CoreDNS |
| 5.6 | `6a757c07e51f`“netfilter: conntrack: allow insertion of clashing entries” | 只有原始方向冲突且应答方向唯一时，败者**只插入应答方向**，打上`IPS_FIXED_TIMEOUT \| IPS_NAT_CLASH`标记，**1秒**后过期。`conntrack -L`里看不到，也不会`drop` |
| 5.10 | 拆分出冲突解决专用计数器`clash_resolve` | `insert_failed`只在无法解决、真正丢包时增加 |

各发行版内核大多回移了这些修改，所以不能只看`uname -r`，要直接读下面的计数器。另外TCP不使用`allow_clash`，不在这种合并范围内。

### 2.3 跑在5.6以上，竞争就结束了吗 — 还有两件事

5.6以上内核不再丢包，但NodeLocal DNSCache仍有两条存在理由。

1. **conntrack表容量。** 即使UDP DNS条目已经收到了应答，它仍会在`nf_conntrack_udp_timeout`（默认30秒）内留在表中。检测到双向流量的条目使用`nf_conntrack_udp_timeout_stream`（默认120秒）。在每秒大量查询的节点上，表里会被“最近30秒的查询”填满；接近`nf_conntrack_max`时就会出现`early_drop`和插入失败。一个繁忙节点占用数万条DNS conntrack并不少见。
2. **DNAT与冲突处理本身的开销。** 每次查询都要创建conntrack条目、评估NAT规则，发生冲突时还要多建一条只存活1秒的隐藏条目。NodeLocal DNSCache文档里“减少conntrack竞争并避免UDP DNS条目填满conntrack表”的说法，指的正是这两点。

### 2.4 诊断 — `conntrack -S`与`/proc/net/stat/nf_conntrack`

装有conntrack-tools时可以直接看每CPU统计：

```bash
sudo conntrack -S
# cpu=0  found=... insert_failed=0 drop=0 early_drop=0 error=0 search_restart=0 clash_resolve=0
# cpu=1  ...
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
sysctl net.netfilter.nf_conntrack_udp_timeout net.netfilter.nf_conntrack_udp_timeout_stream
```

没有工具时，`/proc/net/stat/nf_conntrack`的第一行就是列名。5.10及以上有`clashres`列。

```bash
head -1 /proc/net/stat/nf_conntrack
# entries  clashres  found  new  invalid  ignore  delete  chainlength  insert  insert_failed  drop  early_drop  icmp_error ...
```

| 计数器 | 5.10以上的含义 | 5.10以前的含义 |
|---|---|---|
| `clash_resolve`（`clashres`） | 通过合并或仅应答方向插入而**解决**的冲突数 | 不存在 |
| `insert_failed` | 仅当冲突无法解决、报文被**丢弃**时增加 | 连合并解决的冲突也一起计入 |
| `drop` | 被conntrack丢弃的报文 | 相同 |
| `early_drop` | 表满时淘汰旧条目的次数 | 相同 |

如果`clash_resolve`持续上涨而`insert_failed`平稳，说明内核已经替你解决了竞争。5.10以上若`insert_failed`仍随DNS超时上升，就要查其他原因：上游故障、`nf_conntrack_max`不足、丢包等。同时用`dmesg -T | grep -i conntrack`检查“table full”。

### 2.5 解析器选项何时还用得上

glibc提供了一些规避选项：

- `options single-request`：收到A应答后才发AAAA，多一次往返，但消灭同一5-tuple冲突。
- `options single-request-reopen`：发第二个查询前关闭并重开套接字，换一个源端口，5-tuple就不同了。
- `options use-vc`：只用TCP发DNS，握手强制了顺序。

在内核5.6以上（或已回移补丁）的环境里，这些选项对于防丢包已无必要，反而增加延迟和查询数。真正有用的场景是5.6以下内核，或者交替丢弃A/AAAA的中间设备。反过来，**Alpine的musl根本不读这三个选项**，下一章展开。

## 3. glibc与Alpine musl — 解析器陷阱

### 3.1 同一个resolv.conf，不同的解析器

Pod内负责解析名字的主体随语言和运行时而变。JVM（`InetAddress`）、Python、Node的`dns.lookup`和大多数C程序调用libc的`getaddrinfo()`；静态链接的Go二进制绕过libc，自己读`/etc/resolv.conf`；gRPC C-core和Node的`dns.resolve`使用c-ares。所以先要确认“哪个解析器在处理这个Pod的DNS”，而基础镜像若是Alpine，libc就是musl，问题随之而来。

### 3.2 glibc的默认值与选项

- 默认值：`ndots` 1（上限15，超出静默截断）、`timeout` 5秒（RES_TIMEOUT，上限30）、`attempts` 2（RES_DFLRETRY，上限5）。
- 搜索列表长度：glibc 2.25及以前限制为6个域、256字符；2.26以后没有限制。但glibc 2.28存在搜索路径超过255字符会`abort()`的已知问题，因此kubelet会丢掉超过253字符（`DNS1123SubdomainMaxLength`）的条目。
- A与AAAA并行查询从2.9起是默认行为，由`single-request`、`single-request-reopen`（2.9+）、`use-vc`（2.14+）控制。
- `no-aaaa`（2.36+）把AAAA查询转成A查询，适合没有IPv6的环境做诊断，与EDNS0、DNSSEC校验不兼容，不要作为生产默认。
- 某个候选名返回SERVFAIL或超时，glibc仍会继续尝试下一个候选名和下一个nameserver。

### 3.3 musl（Alpine）— 哪里不同

| 项目 | glibc（Debian、Ubuntu、Distroless） | musl（Alpine） |
|---|---|---|
| 读取的选项 | `ndots`、`timeout`、`attempts`、`single-request`、`single-request-reopen`、`use-vc`、`rotate`、`no-aaaa`、`edns0`等 | **只读`ndots`、`timeout`、`attempts`**，其余忽略 |
| A与AAAA查询 | 2.9起并行、同一套接字，可配串行选项 | 同一套接字并行，没有串行选项 |
| 点数达到`ndots`的名字 | 先绝对查询，失败后**回退**到搜索列表 | 只做绝对查询，**不回退** |
| 非NXDOMAIN失败 | 记录后继续下一个候选或服务器 | 第一次超时或SERVFAIL就立刻返回`EAI_AGAIN` |
| 搜索列表长度 | 2.26起无限制（注意2.28的255字符缺陷） | **超过256字符的`search`行会被整行忽略** |
| DNS over TCP | 支持 | **仅musl 1.2.4（Alpine 3.18）起支持**，更早的镜像遇到超过512字节的应答直接失败 |
| EDNS0 | `edns0`选项 | 不支持（查询不带EDNS0，大应答只能依赖TC位与TCP回退） |
| 多个nameserver | 按顺序尝试 | 最多3个**并行**查询，先到先得 |
| DNSSEC AD位 | `trust-ad`选项（默认关） | 始终置位 |

Alpine Pod里常见的三类故障：

1. **过长的`search`行被整行忽略。** 默认三个域（`default.svc.cluster.local svc.cluster.local cluster.local`）约55字符，还有余量。但通过`dnsConfig.searches`加几个公司域名后整行超过256字符，musl就会丢掉整行`search`，把`order-service`这样的短名字解析成NXDOMAIN。这是musl自己的上限，与kubelet的2,048字符上限无关。
2. **遇到非NXDOMAIN失败就停。** 如果某个UDP查询因conntrack竞争（第2章）或丢包消失，musl没有`single-request*`之类的规避选项，立刻返回`EAI_AGAIN`。一个候选名失败就结束整轮搜索，比glibc更脆弱。
3. **较老的Alpine镜像大应答失败。** musl 1.2.4（Alpine 3.18）以前没有DNS over TCP回退，当Headless Service的Pod IP很多或TXT/SRV应答超过512字节时，被截断的应答会被当作失败。用`ldd --version`确认musl版本。

```
$ ldd --version | head -1
musl libc (x86_64) 1.2.4
$ cat /etc/alpine-release
3.18.12
```

### 3.4 诊断命令

```bash
# Pod实际拿到的resolv.conf以及search行长度
kubectl exec deploy/api -- cat /etc/resolv.conf
kubectl exec deploy/api -- sh -c 'awk "/^search /{print length(\$0)}" /etc/resolv.conf'
# 用操作系统解析器直接查同一个名字
kubectl exec deploy/api -- getent hosts api.example.com
# 查看libc（Alpine为musl）
kubectl exec deploy/api -- ldd --version
# kubelet是否截断了搜索列表
kubectl get events --field-selector reason=DNSConfigForming
```

如果`getent hosts`正常而应用失败，应用很可能在用自带解析器（Go的纯Go解析器、c-ares、Netty的TTL感知解析器等）。把CoreDNS查询日志（`log . { class denial error }`，1.15的`-log-format=json`）里的查询名和RCODE并排看，就能立刻知道卡在哪一步。

### 3.5 基础镜像选择

如果外部域名调用多又用Alpine，就同时应用三件事：末尾带点的FQDN或`ndots: "2"`；让`search`行保持在256字符以内；条件允许时启用NodeLocal DNSCache（第5章）。如果遗留服务难以改代码和配置，换成基于glibc的Debian slim、Distroless或Chainguard镜像更快。镜像大小、分层和AOT缓存的选择已在[Spring Boot Docker镜像优化](/zh/posts/spring-boot-docker-image-optimization/)里列表整理。

## 4. CoreDNS v1.15生产Corefile设计

### 4.1 读懂默认Corefile

Kubernetes安装的默认Corefile如下（与官方文档一致，插件清单也是同样结构）：

```
.:53 {
    errors
    health {
        lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
        pods insecure
        fallthrough in-addr.arpa ip6.arpa
        ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf
    cache 30
    loop
    reload
    loadbalance
}
```

- `errors`记录错误日志，`health`开`:8080/health`，`ready`开`:8181/ready`。`lameduck 5s`表示关闭前先标记为不健康并等待5秒。
- `kubernetes cluster.local in-addr.arpa ip6.arpa`负责集群域的权威应答（Service、EndpointSlice、Pod记录）。`pods insecure`是兼容kube-dns的模式，对查询名里内嵌的IP不做校验就返回A记录；与通配符TLS证书组合会被滥用，不需要Pod记录时建议改为`pods disabled`。`ttl 30`是应答TTL上限（0到3600，默认5）。`fallthrough in-addr.arpa ip6.arpa`表示这两个反向域没有记录时交给下一个插件（`forward`）。
- `prometheus :9153`暴露`/metrics`。`cache 30`把应答最多缓存30秒（记录TTL更短则以记录为准）。`forward . /etc/resolv.conf`把集群外名字交给节点上游。
- `loop`在启动时用随机HINFO查询探测转发环路，同一查询见到超过两次就停止进程。`reload`每30秒（抖动±15秒）检查Corefile变化并无中断重载，`loadbalance`随机打乱A、AAAA、MX记录顺序。

Corefile里写的先后不是执行顺序。执行顺序由CoreDNS的`plugin.cfg`固定，请求路径上是`errors` → `log` → `loadbalance` →（`rewrite`、`autopath`）→ `cache` → `hosts` → `kubernetes` → `forward` → 应答。`cache`包在`kubernetes`和`forward`的**外面**，所以两者的应答都会缓存。

```mermaid
flowchart TB
  Q["DNS查询 :53"] --> ERR["errors · log"]
  ERR --> LB["loadbalance"]
  LB --> CACHE{"cache命中?"}
  CACHE -->|"是"| ANS["返回应答"]
  CACHE -->|"否"| K8S{"kubernetes区域?<br/>cluster.local · in-addr.arpa"}
  K8S -->|"是"| KANS["查询Service · EndpointSlice<br/>没有则NXDOMAIN、fallthrough"]
  KANS --> ANS
  K8S -->|"否"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["上游DNS"]
  UP --> ANS
```

### 4.2 基准版本 — CoreDNS 1.15.0与Kubernetes 1.38

| 组件 | 版本 | 日期 | 本文关注点 |
|---|---|---|---|
| Kubernetes | `1.38` | `2026-12-16` | 插件清单固定`coredns:v1.15.0`与`k8s-dns-node-cache:1.27.1` |
| CoreDNS | `1.15.0` | `2026-10-21` | Go 1.27.3。DoQ上游、JSON日志、SERVFAIL缓存、stale与panic修复、7个CVE |
| 上一版CoreDNS | `1.14.7` | `2026-08-19` | Go 1.26.6。`az-pinned`拓扑感知Headless Service（#8388）、stale `prefer_positive`（#8378）、ACME DNS-01（#8310）、HTTP/2转发 |
| NodeLocal镜像 | `1.27.1` | `2026-09-24` | 1.27.2标签（09-30）尚未提升到镜像仓库（5.4节） |

CoreDNS 1.15.0发布说明中与本文直接相关的变更：

- **DNS-over-QUIC上游** — `forward`支持`quic://`（#8474）。按RFC 9250分帧，每个查询一条双向流，复用连接。AXFR、IXFR以`NOTIMP`拒绝。
- **结构化查询日志** — `-log-format=json`把整个进程切到JSON日志（#8553）。查询记录带有类型化字段`client_ip`、`qname`、`qtype`、`rcode`、字节数和`duration_seconds`。默认仍是文本。
- **上游无响应时缓存SERVFAIL** — `forward`超时无应答时，缓存原本什么都收不到，导致同一查询每次都要重新等满上游超时；现在会在既有的`servfail` TTL范围内缓存由失败生成的SERVFAIL（#8629）。
- **cache与stale稳定化** — prefetch空指针panic（#8512）、没有question段的应答不缓存（#8467）、缓存应答不再带AA标志（#8419）、修复基于时间的stale刷新（#8587）、`serve_stale verify`新增`VERIFY_TIMEOUT`（#8579）。
- **autopath与转发修复** — autopath遍历搜索路径时空指针panic（#8517）、`forward`把上游主机名按绝对FQDN处理以免触发搜索域解析（#8563）、上游UDP套接字设置`IP_RECVERR`（#8628）、限制DoT建连重试（#8543）。
- **kubernetes插件** — 支持多IP的Pod（#8635）、从指标文档中去掉实际不存在的`type`标签（#8650）。
- **安全** — 基于Go 1.27.3构建，覆盖CVE-2026-56865、56864、33818、97032、78659、97031、111943等。

各集群的CoreDNS版本常常不一致，先用`coredns_build_info{goversion=…}`确认实际版本，再为这些安全修复升到1.15.0及以上。

### 4.3 `forward`插件 — 上游选择与健康检查

`forward FROM TO...`中`TO`最多15个；不带协议前缀为UDP，`tls://`为DoT，`https://`为DoH，`quic://`（1.15+）为DoQ。给一个文件路径（如`/etc/resolv.conf`）则读取其中的nameserver。

| 选项 | 默认 | 说明 |
|---|---|---|
| `policy` | `random` | `random`、`round_robin`、`sequential` |
| `health_check` | `0.5s` | 出错后按此间隔发`. IN NS`健康检查（非网络错误视为健康）。连续`max_fails`（默认2）次失败标记为下线 |
| `max_concurrent` | 无 | 上游并发查询上限，超过返回`REFUSED`（每个并发查询约2KB内存） |
| `read_timeout` | `2s` | 对每个上游的等待时间 |
| `expire` | `10s` | 空闲连接过期时间 |
| `prefer_udp` | 关 | 即使客户端用TCP，上游也先用UDP（遇TC再转TCP）。`force_tcp`优先 |
| `next`、`failover` | 无 | 收到特定RCODE时转给下一个插件或上游。`failover`不能用`NOERROR` |
| `failfast_all_unhealthy_upstreams` | 关 | 所有上游都不健康时立即返回`SERVFAIL` |

直接写`forward . /etc/resolv.conf`的集群常踩一个坑：如果节点的`/etc/resolv.conf`指向systemd-resolved的`127.0.0.53`，CoreDNS会把查询发给它，而它又绕回CoreDNS自己。`loop`插件在启动时检测到后会停掉进程，CoreDNS Pod进入`CrashLoopBackOff`。这时应改成真实上游IP（`forward . 10.x.x.x`），或给kubelet指定不含回环地址的`--resolv-conf`。

当第5章的NodeLocal DNSCache用TCP（`force_tcp`）把集群域查询交给CoreDNS时，CoreDNS收到的是TCP查询。在`forward`里写`prefer_udp`，CoreDNS对上游仍先走UDP，只有应答被截断时才转TCP。

### 4.4 `cache`插件 — TTL、`serve_stale`与`servfail`

`cache 30`里的30是**上限**。记录TTL为10秒就只缓存10秒，`cache 600`也不会把30秒的记录延长到600秒。默认最小缓存时间是5秒（`success`和`denial`的`MINTTL`）。默认容量每种缓存为256个分片 × 39条 = 9,984条（最小1,024条），满了之后不管TTL随机淘汰。

| 指令 | 作用 | 建议 |
|---|---|---|
| `cache 30` | 所有应答的TTL上限 | 保持默认；记录TTL更短时以记录为准 |
| `success 9984 30` / `denial 9984 5` | 成功应答／NXDOMAIN、NODATA缓存的容量和上限 | 默认值 |
| `prefetch 2 10s 10%` | 热门名字（TTL剩10%以下、10秒间隔内查询2次以上）提前刷新 | 高QPS名字 |
| `serve_stale 1h immediate` | 上游故障时以TTL 0返回过期应答并在后台刷新 | 隔离CoreDNS前面的故障。可用`verify 100ms`限制验证等待时间 |
| `servfail 5s` | SERVFAIL缓存时长（默认5秒，最大5分钟，0关闭） | 保持默认。1.15起也会缓存上游超时生成的SERVFAIL |
| `disable success\|denial [ZONES]` | 关闭特定区域的缓存 | 调试用 |
| `keepttl` | 返回原始TTL而不是剩余TTL | 非权威服务器不建议（下游会使用过期应答） |

`serve_stale`是为了应对“CoreDNS连不上上游”，并不是让已删除Pod的IP继续被使用。它以TTL 0返回，客户端下次还会再问，刷新成功之前会一直拿到TTL 0的过期应答。要和第6章里JVM这类单独缓存地址的客户端TTL设置一起看。

### 4.5 生产Corefile示例

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: coredns
  namespace: kube-system
data:
  Corefile: |
    .:53 {
        errors
        health {
            lameduck 5s
        }
        ready
        kubernetes cluster.local in-addr.arpa ip6.arpa {
            pods disabled
            fallthrough in-addr.arpa ip6.arpa
            ttl 30
        }
        prometheus :9153
        forward . /etc/resolv.conf {
            prefer_udp
            max_concurrent 1000
        }
        cache 30 {
            success 9984 30
            denial 9984 5
            prefetch 2 10s 10%
            serve_stale 1h immediate
            servfail 5s
        }
        loop
        reload
        loadbalance
    }
    corp.internal:53 {
        errors
        cache 30
        forward . 10.0.0.53 10.0.1.53
    }
```

- `pods disabled`表示不提供基于Pod IP的A记录（`1-2-3-4.ns.pod.cluster.local`）。确有kube-dns兼容或SSL证书需求时，才用`pods insecure`（兼容）或`pods verified`（维护Pod缓存，内存更高）。
- 启用`ready`后，把Deployment的readinessProbe指向`httpGet: /ready`（8181），livenessProbe指向`/health`（8080）。`lameduck 5s`与终止顺序要和[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)一起设计。
- 像`corp.internal:53`这样的独立server block可以只把该区域转给内部DNS。
- 需要查询日志时从`log . { class error }`开始；开`class denial`会因`ndots:5`放大导致NXDOMAIN日志暴涨数倍。1.15中可用启动参数`-log-format=json`输出字段化日志。
- `autopath @kubernetes`根据请求来源Pod的IP构造搜索路径，因此需要`pods verified`，且CoreDNS必须看到客户端IP。启用NodeLocal DNSCache后CoreDNS看到的源IP是node-local-dns Pod，autopath就失效了（通常此时会直接选NodeLocal）。如果Pod IP立刻被复用到另一命名空间的Pod，它可能构造出错误的搜索路径；也不支持Windows Pod。

### 4.6 可观测性 — 该看哪些指标

| 指标 | 标签 | 用法 |
|---|---|---|
| `coredns_dns_requests_total` | `server` `zone` `view` `proto` `family` `type` | QPS、A/AAAA比例、UDP/TCP比例 |
| `coredns_dns_responses_total` | `rcode` `plugin`（＋上面通用） | NXDOMAIN比例（`ndots`放大）、SERVFAIL、REFUSED（`max_concurrent`） |
| `coredns_dns_request_duration_seconds` | `server` `zone` `view` | p95/p99延迟（1.15去掉了文档里不存在的`type`标签，#8650） |
| `coredns_cache_hits_total`、`coredns_cache_requests_total` | `type` `zones` | 命中率 = `hits_total / requests_total`。`coredns_cache_misses_total`已弃用 |
| `coredns_cache_entries` | `type` | 是否接近9,984上限 |
| `coredns_cache_served_stale_total` | `zones` | 上游故障期间返回的stale应答数 |
| `coredns_proxy_healthcheck_failures_total` | `proxy_name` `to` `rcode` | 各上游健康检查失败。`coredns_forward_healthcheck_failures_total`已弃用 |
| `coredns_proxy_request_duration_seconds` | `proxy_name` `to` `rcode` | 各上游延迟 |
| `coredns_forward_healthcheck_broken_total` | — | 所有上游都不健康（随机发送） |
| `coredns_kubernetes_dns_programming_duration_seconds` | `service_kind` | Service创建到DNS生效的SLI |
| `coredns_build_info` | `version` `revision` `goversion` | 集群间CoreDNS版本漂移 |

```promql
# rcode分布
sum by (rcode) (rate(coredns_dns_responses_total[5m]))
# 缓存命中率
sum(rate(coredns_cache_hits_total[5m]))
  / sum(rate(coredns_cache_requests_total[5m]))
# 各上游p95延迟
histogram_quantile(0.95,
  sum by (le, to) (rate(coredns_proxy_request_duration_seconds_bucket{proxy_name="forward"}[5m])))
```

如果NXDOMAIN突然升高，先用日志确认是哪些名字在重复出现，再看新部署的应用是不是用短名字调用外部域名。`coredns_kubernetes_dns_programming_duration_seconds`是Kubernetes SIG Scalability定义的DNS编程延迟SLI，可用来对Service和EndpointSlice传播延迟告警。日志和指标流水线与SLO告警设计见[结构化日志与指标设计](/zh/posts/structured-logging-and-metrics-design/)和[SLO与燃烧率告警](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)。

## 5. NodeLocal DNSCache架构与迁移现状

### 5.1 设计 — 用NOTRACK跳过DNAT，由同节点应答

NodeLocal DNSCache（KEP-1024，v1.18起Stable）在每个节点以DaemonSet方式运行DNS缓存代理，让Pod的DNS查询不必跨节点到CoreDNS，而在本节点得到应答。它的工作机制比较特别。

1. DaemonSet以`hostNetwork: true`、`priorityClassName: system-node-critical`运行，在节点上创建名为`nodelocaldns`的dummy接口并绑定链路本地IP（通常是`169.254.20.10`，推荐段为`169.254.0.0/16`或IPv6的`fd00::/8`）。kube-proxy为iptables模式时，这个接口**同时绑定kube-dns的ClusterIP**。
2. node-cache在iptables `raw`表PREROUTING/OUTPUT添加规则，把发往/来自本地IP 53端口的报文标记为`NOTRACK`，并在filter表INPUT/OUTPUT加`ACCEPT`。打了NOTRACK的报文不被conntrack跟踪，而没有conntrack就无法做NAT（DNAT）。因此报文**跳过kube-proxy的ClusterIP DNAT**，目的地址仍是ClusterIP。
3. 由于ClusterIP绑在dummy接口上，内核把它当成本地地址，监听ClusterIP:53的node-local-dns就会收到报文。Pod保持原来的`--cluster-dns`（ClusterIP）不变。kube-proxy为IPVS模式时，IPVS占用ClusterIP、无法绑到dummy接口，所以node-local-dns只监听链路本地IP，kubelet的`--cluster-dns`也必须改成这个IP。
4. 缓存未命中时，集群域（`cluster.local`等）查询通过**`force_tcp`**发往第二个Service**`kube-dns-upstream`**（选择同一批CoreDNS Pod）的ClusterIP。这个ClusterIP会被kube-proxy正常DNAT到真实的CoreDNS Pod；因为是TCP，连接关闭后conntrack条目也随之移除。
5. 集群外的名字（`.`区块）不经过CoreDNS，直接发往节点的上游（`__PILLAR__UPSTREAM__SERVERS__`）。

```mermaid
flowchart TB
  POD["Pod<br/>resolv.conf: kube-dns ClusterIP"] --> RAW["raw PREROUTING<br/>NOTRACK · 跳过NAT"]
  RAW --> NL["node-local-dns DaemonSet<br/>169.254.20.10 · ClusterIP:53"]
  NL -->|"缓存命中"| POD
  NL -->|"cluster.local未命中<br/>force_tcp"| UPSVC["kube-dns-upstream Service<br/>kube-proxy DNAT"]
  UPSVC --> CD["CoreDNS 1.15.0<br/>kubernetes插件"]
  NL -->|"外部域名<br/>直奔节点上游"| UP["节点上游DNS"]
```

这种结构带来的差异：

| 项目 | 默认（ClusterIP → CoreDNS） | NodeLocal DNSCache |
|---|---|---|
| Pod→DNS跳数 | DNAT后可能到其他节点的CoreDNS | 同节点的node-local-dns |
| conntrack | 每个Pod的UDP条目保留30秒，还有冲突解决开销 | Pod→缓存这一跳是NOTRACK（无条目）；缓存→CoreDNS是TCP |
| 缓存 | CoreDNS缓存最多30秒 | 节点缓存（成功30秒、失败5秒）加CoreDNS缓存 |
| 外部域名查询 | CoreDNS → 上游 | node-local-dns → 节点上游（绕过CoreDNS） |
| API watch | CoreDNS监听Service和EndpointSlice | node-local-dns没有`kubernetes`插件，**不watch API**（内存与集群规模无关） |
| `autopath` | 可用 | 不可用（客户端IP显示为node-local-dns） |
| 可观测性 | CoreDNS指标 | 按节点的`:9253`指标（外部查询从CoreDNS指标中消失） |
| 运维复杂度 | 低 | DaemonSet、dummy接口、iptables、逐节点升级 |

内存取决于每节点缓存大小。默认9,984条填满约30MB，再加上并发查询（`max_concurrent`）对应的goroutine内存。如果内存上限设得太低导致`OOMKilled`，容器残留的iptables规则没被清理，要等它重启期间该节点DNS会短暂中断。更稳的做法是先不设上限跑一遍测峰值，需要时采用VerticalPodAutoscaler recommender的建议值。

### 5.2 实际清单与安装

Kubernetes 1.38插件的`nodelocaldns.yaml`使用的Corefile如下（占位符在安装时替换）：

```
__PILLAR__DNS__DOMAIN__:53 {
    errors
    cache {
        success 9984 30
        denial 9984 5
    }
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__CLUSTER__DNS__ {
        force_tcp
    }
    prometheus :9253
    health __PILLAR__LOCAL__DNS__:8080
}
in-addr.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
ip6.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
.:53 {
    errors
    cache 30
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__UPSTREAM__SERVERS__
    prometheus :9253
}
```

DaemonSet里的node-cache容器用以下参数启动：

```
args: ["-localip", "__PILLAR__LOCAL__DNS__,__PILLAR__DNS__SERVER__", "-conf", "/etc/Corefile", "-upstreamsvc", "kube-dns-upstream"]
image: registry.k8s.io/dns/k8s-dns-node-cache:1.27.1
```

安装步骤与官方文档一致，替换方式因kube-proxy模式而异。

```bash
coredns=$(kubectl get svc kube-dns -n kube-system -o jsonpath='{.spec.clusterIP}')
localdns=169.254.20.10

# kube-proxy iptables模式：保留ClusterIP
sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/__PILLAR__DNS__SERVER__/$coredns/g" nodelocaldns.yaml

# kube-proxy IPVS模式：去掉ClusterIP绑定，并把kubelet --cluster-dns改为$localdns
# sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/,__PILLAR__DNS__SERVER__//g; s/__PILLAR__CLUSTER__DNS__/$coredns/g" nodelocaldns.yaml

kubectl apply -f nodelocaldns.yaml
```

验证：

```bash
kubectl -n kube-system get ds node-local-dns
kubectl -n kube-system rollout status ds/node-local-dns
# 在节点上：dummy接口与NOTRACK规则
ip addr show nodelocaldns
iptables -t raw -S PREROUTING | grep 169.254.20.10
# 用临时Pod直接查询本地IP
kubectl run tmp-dns --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup kubernetes.default.svc.cluster.local 169.254.20.10
```

如果集群用NetworkPolicy限制了DNS出口，要注意：iptables模式下Pod的目的IP仍是kube-dns ClusterIP，现有策略照常匹配；而在IPVS模式或基于eBPF的kube-proxy替代（如Cilium）下`--cluster-dns`变为链路本地IP时，需要为链路本地IP的53端口放行。与Cilium DNS代理及L7策略的组合在[Kubernetes NetworkPolicy与Cilium（eBPF）实战设计](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)里讨论过。

### 5.3 优缺点 — 何时启用

- 启用的信号：单节点DNS QPS高；CoreDNS的CPU和副本数持续上涨；conntrack `early_drop`或表使用率高；DNS p99尾延迟与跨节点跳转相关；大部分节点是Linux而非Windows。
- 启用前确认：没有在用`autopath`（不能共存）；没有仅靠CoreDNS指标看外部查询的看板和告警（外部查询会绕过CoreDNS）；按节点的指标采集（`:9253`）已就绪；具备节点级别的iptables管理权限（NET_ADMIN）。
- 升级通过替换DaemonSet镜像完成。清单里`rollingUpdate.maxUnavailable`为10%，节点逐个重启，其间DNS可能短暂闪断。正常终止时iptables规则的清理顺序在1.26.8中修复（见下）。

### 5.4 迁移现状与发布 — 标签1.27.2，提升到1.27.1

截至2026年底，这个项目的版本状态有些容易混淆。直接查看仓库和标签的结果如下：

| 版本 | 日期 | 说明 |
|---|---|---|
| `1.26.8` | `2026-01-07` | `kubernetes/dns`仓库的最后一个标签。包含#690（2025-12-04合并），修正了正常终止时先删iptables规则再删dummy接口的顺序 |
| `1.27.0` | `2026-09-23` | `kubernetes-sigs/node-local-dns`仓库（2026-04-13创建）的第一个标签 |
| `1.27.1` | `2026-09-24` | **当前已提升到镜像仓库的最新镜像。** Kubernetes 1.38插件清单也固定此标签 |
| `1.27.2` | `2026-09-30` | 标签存在，但`registry.k8s.io/dns/k8s-dns-node-cache:1.27.2`镜像尚未提升 |

- 新仓库没有任何GitHub Release对象，确认版本要看标签以及`kubernetes/k8s.io`仓库中`registry.k8s.io/images/k8s-staging-dns/images.yaml`的提升列表。
- Issue #67（2026-12-15，open）正在请求构建并提升1.27.2镜像；正文指出提升列表最新为1.27.1，Trivy在1.27.1镜像（基于Debian 12.12）上报告15项（High 14、Critical 1）。Issue #68（2026-12-16）报告1.27.1有11项Critical。这些都是基础镜像包的扫描器结果。
- Issue #45（2026-08-27）说明1.26.8的2个High CVE在`master`已修复：CVE-2026-33186（gRPC-Go授权绕过，CVSS 9.1，镜像为grpc v1.77.0，修复于1.79.3，master为1.83.0）和CVE-2025-68121（crypto/tls会话恢复缺陷，Go 1.25.5 → 1.25.7）。DNS缓存并不实际使用这两条路径，但扫描器会拦住，迫使用户申请例外或自行构建。
- Issue #33“Cutting new versions”（2026-07-03，12-17更新）指出迁移后`master`相比1.26.8已积累29个提交却没有新发布；双栈支持（#40）等也仍处于open。

实际结论：目前使用**1.27.1**并关注#67的提升进展。如果合规扫描必须上1.27.2，就从`1.27.2`标签自己构建镜像推到内部仓库，或者等提升后固定该标签。在只有标签、没有镜像时把清单改成1.27.2会出现`ImagePullBackOff`。

## 6. JVM DNS缓存与Keep-Alive陷阱，以及12项实战检查清单

### 6.1 JVM在两处缓存DNS

在JVM（OpenJDK 25/26）中，名字解析结果会留在两层里。

1. **`InetAddress`地址缓存** — 整个JVM共享。`HttpClient`、RestClient、JDBC驱动、gRPC-java等所有走`InetAddress`的路径都看这份缓存。它**不读取DNS记录的TTL**：无论CoreDNS `ttl 30`还是NodeLocal的30秒缓存，都与JVM保留地址的时长无关，时长由JVM安全属性决定。
2. **HTTP连接池的Keep-Alive** — 建立过的TCP连接会留在池中复用。连接绑定在建立时的IP上，所以DNS缓存TTL再低，在新建连接之前仍然会一直打到旧Pod IP。

| 安全属性 | 默认值 | 含义 |
|---|---|---|
| `networkaddress.cache.ttl` | `30秒` | 成功解析的缓存。-1永久，0不缓存 |
| `networkaddress.cache.negative.ttl` | `10秒` | 失败解析的缓存。0关闭 |
| `networkaddress.cache.stale.ttl` | `0`（未使用） | TTL过期后重新解析失败时，保留该名字的时长。若大于`cache.ttl`，则以`cache.ttl`为周期尝试刷新 |

OpenJDK代码里`InetAddressCachePolicy.DEFAULT_POSITIVE`为30，`$JAVA_HOME/conf/security/java.security`中`networkaddress.cache.negative.ttl=10`没有被注释。关于默认值有个常见误解：JDK 23及以前，安装了Security Manager时`networkaddress.cache.ttl`实质上永久（-1），没有时是30秒。JDK 24通过JEP 486移除Security Manager（JDK-8338412）后，默认行为统一为**缓存30秒**。“JVM默认永久缓存DNS”的说法来自旧JDK加Security Manager的环境。无论如何，都不应依赖默认值，明确设置更稳妥。

### 6.2 在哪里、怎么设置 — `-D`无效

这三项是**安全属性**，不是系统属性。`-Dnetworkaddress.cache.ttl=5`和`System.setProperty(...)`都无效。只要有守护线程碰过`InetAddress`，策略就被锁定，所以即使在启动时调用`Security.setProperty()`也要注意顺序。

1. **`java.security`文件（最可靠）** — 打开`$JAVA_HOME/conf/security/java.security`（Java 11+）里的注释并填值。容器镜像里可以在Dockerfile中打补丁并用grep校验：

```dockerfile
RUN sed -i 's/^#*networkaddress.cache.ttl=.*/networkaddress.cache.ttl=15/' "$JAVA_HOME/conf/security/java.security" \
 && grep -q '^networkaddress.cache.ttl=15' "$JAVA_HOME/conf/security/java.security"
```

   不方便改镜像时，把只有`networkaddress.cache.ttl=15`一行的文件通过`-Djava.security.properties=/app/java.security`传入。它追加在主文件之后，同名键以它为准（用`==`则完全替换主文件）。
2. **`Security.setProperty()`（代码）** — 在触碰网络、JMX、DNS的任何代码之前调用。Spring Boot的话就是`main`的第一行：

```java
public static void main(String[] args) {
    Security.setProperty("networkaddress.cache.ttl", "15");
    Security.setProperty("networkaddress.cache.negative.ttl", "5");
    SpringApplication.run(Application.class, args);
}
```

3. **JDK内部属性兜底（次选）** — 仅当安全属性为空时才读取`sun.net.inetaddr.ttl`和`sun.net.inetaddr.negative.ttl`系统属性，可以写`-Dsun.net.inetaddr.ttl=15`，但它是JDK内部API，官方文档也建议用第1、2种。在容器里保留`grep networkaddress $JAVA_HOME/conf/security/java.security`和启动日志里的`Security.getProperty("networkaddress.cache.ttl")`，以后就不会混淆。

### 6.3 该设什么值

先梳理Kubernetes侧的TTL：`kubernetes`插件`ttl 30`、NodeLocal缓存成功30秒/失败5秒、云负载均衡域名通常60秒。原则是让JVM缓存不长于它们。

| 场景 | `cache.ttl`建议 | 原因 |
|---|---|---|
| Headless Service或Pod IP经常变化的客户端 | 5～15秒 | 滚动发布、缩容后尽快使用新地址 |
| 普通HTTP API和内部服务 | 15～30秒 | 显式固定默认的30秒，兼顾QPS与新鲜度 |
| AWS SDK等云端点 | 5秒（厂商建议） | 反映ALB/NLB的IP轮换 |
| 数据库代理、故障转移端点 | 5～15秒 + 连接最大寿命 | 需要新连接连到新端点（配合HikariCP `maxLifetime`默认30分钟） |

- 避免设成`0`（不缓存）：每次建立连接都要做libc查询，连接率高的服务会让CoreDNS QPS成倍上涨。
- `negative.ttl`默认10秒，会把“服务刚从0扩容或刚部署、DNS还不存在”的失败再延长10秒。重视快速恢复时降到2～5秒。
- `stale.ttl`设为60～300秒时，CoreDNS短暂失败时JVM会用旧地址继续尝试而不是抛`UnknownHostException`。如果Pod IP复用频繁，打到旧IP的风险更大，所以设短一些，或保持默认（0）也行。

### 6.4 Keep-Alive连接无视TTL — Spring Boot #19376

Spring Boot Issue #19376报告的是“Aurora数据库端点的IP因故障转移变了，但应用仍连着旧IP”。维护者的回答是：如果每次新建连接就能解决，那就不是DNS缓存问题，而是被保活的keep-alive连接没有关闭，一直发往旧IP。确实，即使调低DNS TTL，只要连接池还活着，新IP只会被新连接用到。反过来，强制新建连接后，JVM的`InetAddress`缓存就会成为下一个瓶颈。两层都要看。

| 客户端 | DNS路径 | 连接寿命设置 |
|---|---|---|
| JDK `HttpClient` | `InetAddress`缓存 | 默认keep-alive；旧环境用`Connection: close`绕过，但不推荐 |
| Apache HttpClient 5（RestClient） | `SystemDefaultDnsResolver` → `InetAddress`缓存 | `ConnectionConfig.custom().setTimeToLive(...).setIdleTimeout(...)`，通过`PoolingHttpClientConnectionManagerBuilder.setDefaultConnectionConfig(...)`设置 |
| Reactor Netty（WebClient） | 默认走`InetAddress`；Netty的`DnsAddressResolverGroup`能感知记录TTL | `ConnectionProvider.builder().maxIdleTime(...).maxLifeTime(...).evictInBackground(...)` |
| gRPC-java | gRPC DNS解析器，定期重新解析 | 频道keepalive、`MAX_CONNECTION_AGE`、`MAX_CONNECTION_IDLE` |
| JDBC（HikariCP） | 驱动使用`InetAddress` | `maximumPoolSize`、`maxLifetime`（默认30分钟） |

```java
// Apache HttpClient 5
ConnectionConfig config = ConnectionConfig.custom()
        .setTimeToLive(TimeValue.ofMinutes(5))
        .setIdleTimeout(TimeValue.ofMinutes(1))
        .build();
PoolingHttpClientConnectionManager cm = PoolingHttpClientConnectionManagerBuilder.create()
        .setDefaultConnectionConfig(config)
        .build();

// Reactor Netty
ConnectionProvider provider = ConnectionProvider.builder("api")
        .maxConnections(200)
        .maxIdleTime(Duration.ofSeconds(30))
        .maxLifeTime(Duration.ofMinutes(5))
        .evictInBackground(Duration.ofMinutes(1))
        .build();
```

连接最大寿命（`maxLifeTime`、`setTimeToLive`）一到就会新建连接，此时也会重新做DNS查询。把它设得比记录TTL（30秒）加JVM TTL（15秒）稍长一些，并用`evictInBackground`或`evictIdleConnections`及时清理空闲连接，滚动更新后流量就会转到新Pod。超时和连接池容量的取值见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

### 6.5 检查与诊断

```bash
# 镜像内的java.security值
kubectl exec deploy/api -- sh -c 'grep -E "^networkaddress" "$JAVA_HOME/conf/security/java.security"'
# JVM实际读到的值（启动日志或jcmd）
jcmd <pid> VM.system_properties | grep -i inetaddr
# 在Pod内用操作系统解析器查同名域名
kubectl exec deploy/api -- getent hosts api.example.com
# 仍在使用的旧连接
ss -tnp | grep <服务端口>
```

如果JVM里`getent`能重新解析，而应用失败或仍走旧IP，就看`Security.getProperty("networkaddress.cache.ttl")`的值和连接池状态。反过来，新建连接也走旧IP时，JVM缓存设置很可能只通过`-D`传入、被静默忽略了。

### 6.6 12项实战检查清单

1. **直接查看Pod的`/etc/resolv.conf`。** 记下`ndots:5`、`search`列表和长度；如果kubelet截断了搜索列表，查看`DNSConfigForming`警告事件。
2. **外部调用使用末尾带点的FQDN或`dnsConfig.options ndots: "2"`。** 依赖`service.namespace`简写的团队不要降到`ndots: "1"`。
3. **检查`dnsConfig.searches`的个数（32）和总长度（2,048字符）。** 把`.`放在搜索列表首位的方法需K8s 1.34及以上并配合`dnsPolicy: None`。
4. **若用Alpine/musl，牢记256字符的`search`限制以及`single-request*`、`use-vc`无效。** 使用musl 1.2.4（Alpine 3.18）及以上，用`ldd --version`确认。
5. **把CoreDNS升到1.15.0及以上，**并确保节点的`/etc/resolv.conf`不指向`127.0.0.53`（避免`loop`插件导致`CrashLoopBackOff`）。
6. **Corefile配齐`ready`、`health lameduck 5s`、`cache`（写明`serve_stale`、`prefetch`、`servfail`）、`forward`（`prefer_udp`、`max_concurrent`）、`loadbalance`、`loop`、`reload`；**不需要Pod记录时把`pods`模式设为`disabled`。
7. **把CoreDNS指标接入看板和告警。** 关注RCODE分布、缓存命中率（`hits_total / requests_total`）、上游健康失败（`coredns_proxy_healthcheck_failures_total`）、上游p95以及`coredns_build_info`的版本漂移。
8. **在节点上监控conntrack计数器。** 内核5.10及以上要区分`clash_resolve`与`insert_failed`，同时看`nf_conntrack_count/max`和`early_drop`。
9. **在高DNS QPS节点部署NodeLocal DNSCache 1.27.1，**内存上限实测后再定。注意`OOMKilled`会残留iptables规则、让DNS短暂中断。
10. **NodeLocal DNSCache不要与`autopath`同用，**按kube-proxy模式（iptables/IPVS）选择清单和`--cluster-dns`；确认出口NetworkPolicy没有拦截链路本地IP:53。
11. **用`java.security`文件或启动时`Security.setProperty()`显式设置JVM `networkaddress.cache.ttl`（默认30秒），**并知道`-D`与`System.setProperty()`无效。按工作负载调整`negative.ttl`（默认10秒）。
12. **让HTTP客户端连接池的最大寿命、空闲过期与DNS TTL对齐，**并验证在滚动更新和伸缩事件后流量确实转到新Pod。

Kubernetes DNS不是一行Corefile就能讲完的事。Pod生成的`resolv.conf`与查询数、节点内核的conntrack、容器libc、CoreDNS的插件与缓存、外层的JVM缓存和连接池，这五层共享着彼此的假设。把上面12项梳理一遍，下次出故障时五分钟内就能定位究竟是哪一层对不上。
