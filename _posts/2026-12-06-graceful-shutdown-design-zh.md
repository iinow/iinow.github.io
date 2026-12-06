---
layout: post
title: "优雅停机实战设计：SpringBoot与Kubernetes零停机发布的终止顺序"
summary: "只打开 server.shutdown=graceful，发布时的502依然存在。Pod进入Terminating的瞬间，kubelet的SIGTERM与控制面的端点摘除以不同速度同时开始。本文按实务顺序整理：preStop如何吸收这段时差、terminationGracePeriodSeconds的预算怎么算、SmartLifecycle phase逆序与执行器默认终止行为。"
image: /img/og/graceful-shutdown-design-zh.png
image_alt: "优雅停机实战设计：SpringBoot与Kubernetes零停机发布的终止顺序"
category: 开发
lang: zh
ref: graceful-shutdown-design
permalink: /zh/posts/graceful-shutdown-design/
---

<dl class="facts">
  <div><dt>终止预算</dt><dd>60<small>秒</small></dd></div>
  <div><dt>preStop等待</dt><dd>10<small>秒</small></dd></div>
  <div><dt>Web服务器drain phase</dt><dd>MAX<small> − 1024</small></dd></div>
  <div><dt>默认phase超时</dt><dd>30<small>秒</small></dd></div>
</dl>

## “只有发布的时候出现502”

周一早上，发布告警弹出的三分钟里，监控上出现502。平时是0条。`server.shutdown=graceful` 打开了，`preStop` 也加了。但Pod换得越频繁，那点502就越明显。

原因不止一个。**删除Pod和把Pod从流量路径上摘掉，是两个系统以两种速度在做的事。** kubelet收到通知的瞬间就开始终止容器，控制面同时更新端点列表。两者互不等待。

先把错误的名字理清。**502** 是网关（nginx、ALB）连不上上游（connection refused），或者响应途中连接被重置。**504** 是上游没有及时响应。终止顺序设计错了多半出502，超时设得太短多半出504。

本文按这个顺序展开：K8s删除Pod的两条并行路径、`preStop` 吸收的时差、PID 1与信号、`terminationGracePeriodSeconds` 预算、Spring Boot内部的phase逆序、Web服务器drain覆盖不到的线程池与后台任务，最后一整套YAML和验证方法。

| Spring Boot | `server.shutdown` 默认值 |
|---|---|
| 3.3及以前 | `immediate` |
| 3.4 ~ 4.2 | `graceful` |

3.4起，内嵌Web服务器的优雅停机成为默认值。所以在新版本上它是“本来就开着”的状态，而502依然会在它之上出现。

## 1. Pod终止同时走两条路径

不管 `kubectl delete pod` 还是滚动更新，一个Pod消失的过程中都有两个流程并行。

### 1.1 kubelet路径 —— 收到通知立刻开始

API服务器在Pod上写入 `deletionTimestamp` 和 `terminationGracePeriodSeconds` 之后，该节点上的kubelet立即开始本地终止。**grace period的倒计时也从这里开始。**

1. 如果有 `preStop` 钩子，就在容器内执行，并**等它结束。**
2. 请求容器运行时发送TERM。如果镜像定义了不同的 `STOPSIGNAL`，就发那个信号。
3. 等grace period耗尽，对剩下的进程发送SIGKILL。

这里有两个要点。第一，**`preStop` 不占用独立的时间，它与grace period共用同一份预算。** 第二，如果 `preStop` 超过了grace period，kubelet会申请一次性的2秒延长，然后直接SIGKILL。这2秒不是该写进设计的值，只是让事故晚一点点发生。

### 1.2 控制面路径 —— 异步跟上

几乎同一时刻，控制面判断如何在端点列表里处理这个Pod。终止中的Pod不会立刻从列表中消失，而是被标记为 `terminating: true`、`serving: false`。这个标记要先传到每个节点的kube-proxy（iptables/IPVS规则），再经过Ingress控制器和负载均衡器API，最终到达数据面，流量才真正停止过来。

每一段都有轮询周期和传播延迟。AWS Load Balancer Controller方面公开的测量值是：ALB的API传播在60秒以内，kube-proxy的iptables规则更新为10~30秒。集群规模、模式和控制器版本都会影响它，所以别照抄这些数字，要在自己的环境里测。要记住的只有一点——**这条路径不是0秒。**

### 1.3 两条路径的时差就是502

```mermaid
sequenceDiagram
  participant API as kube-apiserver
  participant LB as kube-proxy / Ingress / ALB
  participant KL as kubelet
  participant APP as Spring Boot应用
  API->>API: 在Pod上记录deletionTimestamp
  par kubelet路径
    KL->>APP: 执行preStop sleep 10秒
    Note over KL,APP: 这10秒内应用仍然存活<br/>照常处理进来的请求
    KL->>APP: 发送SIGTERM
    APP->>APP: 拒绝新连接并完成在途请求
  and 控制面路径
    API->>LB: 更新EndpointSlice serving false terminating true
    LB->>LB: 更新iptables · IPVS规则
    LB->>LB: 传播Ingress · LB目标摘除
  end
  Note over LB,APP: 传播晚了，请求就会到达已关闭的socket<br/>502 Bad Gateway 或 connection reset
```

归纳一下。

- `server.shutdown=graceful` 起作用是在**收到SIGTERM之后**：拒绝新连接，把在途请求做完。
- 还留在路由表里的请求，应用无法挽回。它们会到达socket已关闭的Pod，变成502。
- “开了graceful为什么还有502”不是矛盾。应用的终止可能**早于**流量路径的清理，改变这个顺序的正是 `preStop`。

## 2. preStop买下这段时差

`preStop` 执行期间，应用**还没有收到SIGTERM**。所以它活着，进来的请求照常处理。这段时间里，控制面路径把Pod从流量路径上摘掉。

所以 `preStop` 做的不是“停止应用”，而是**“在应用停止之前，为路由清理争取时间”。**

```yaml
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 10"]
```

- distroless镜像里经常没有 `sleep` 可执行文件。`["/bin/sh", "-c", "sleep 10"]` 这种写法最稳妥。这个命令由kubelet在容器内以exec方式运行，与第3节的PID 1问题无关。
- `preStop` 失败时kubelet会杀掉容器。`sleep` 几乎不会失败，但如果放了脚本，要看退出码。
- 并不是每个容器都需要同一个钩子。没有sidecar的常规结构，只给主容器加就够了。

### 2.1 等多久

答案取决于流量经过的路径。可以作为起点的值如下。

| 路径 | preStop起始值 | 原因 |
|---|---|---|
| 只有Service（ClusterIP、NodePort） | 5~10秒 | kube-proxy规则更新 |
| 经过Ingress控制器（nginx等） | 10~20秒 | 控制器反映端点变更 |
| ALB/NLB（AWS Load Balancer Controller） | 30~60秒 | 控制器处理加ELB API传播 |

用ALB的话，还要一起看目标组的注销延迟（`deregistration_delay.timeout_seconds`）。默认值是**300秒**，如果原样保留、把 `preStop` 设成300秒，一次滚动发布就要五分多钟。所以通常把注销延迟降到30~60秒，再让 `preStop` 与它匹配。

两个值的目的不同。**注销延迟是已经开始的请求做完的时间**，**`preStop` 是路由清理的时间**。注销延迟削得太狠，长请求就会以5xx断开。

## 3. PID 1必须收到SIGTERM

Dockerfile的 `ENTRYPOINT` 写成shell form的话，信号到不了JVM。

```dockerfile
# shell form: /bin/sh -c "java -jar app.jar" 成为PID 1
ENTRYPOINT java -jar app.jar

# exec form: java 成为PID 1
ENTRYPOINT ["java", "-jar", "app.jar"]
```

shell form里 `/bin/sh` 成为PID 1，而sh不会把SIGTERM转发给子进程。JVM收不到TERM，压根不会开始drain，grace period结束后被SIGKILL。退出码是**137**（128 + 9）。用SIGTERM正常退出则是**143**（128 + 15）。

这样确认：

```bash
kubectl exec deploy/order-api -- cat /proc/1/cmdline | tr '\0' ' '
# java -jar app.jar  → 正常
# /bin/sh -c java ...  → shell form，信号会丢失
```

如果通过启动脚本运行，就加上 `exec`。`exec` 用JVM替换shell，把PID 1交出去。

```sh
#!/bin/sh
exec java $JAVA_OPTS -jar /app/app.jar
```

## 4. 终止时间预算 —— terminationGracePeriodSeconds

### 4.1 公式

`terminationGracePeriodSeconds` 必须覆盖 **preStop + 所有phase的drain + 余量**。

```text
terminationGracePeriodSeconds ≥ preStop + Σ(phase超时) + 余量
```

preStop 10秒、Web服务器drain 20秒、后台任务drain 20秒、余量10秒，就是**60秒**。数字的确定顺序最好反过来：先用“最长的请求有几秒”定drain超时，再按路径定 `preStop`，最后全部加起来得到grace period。

```text
0s        10s            30s              50s       60s
| preStop |─ Web drain ──|─ 后台任务drain ─|─ 余量 ─|
          ↑ SIGTERM      ↑ 最后一个请求    ↑ 回调
```

余量的用途不止一个。那些超时是**上限**，实际drain在请求结束的瞬间就完成，所以平时的终止远快于此。余量覆盖的是其上的Bean销毁、JVM退出（线程清理、关闭钩子）以及kubelet的观测延迟。

### 4.2 超了会怎样

- **preStop超过grace period** → 2秒延长后SIGKILL。容器连drain都没开始。
- **SIGTERM之后剩下的时间比drain短** → 请求处理中被SIGKILL。用户看到502/504。
- 症状表现为 `kubectl describe pod` 里的 `Last State: Terminated, Reason: Error, Exit Code: 137`。但137也可能是OOMKilled，所以一定要看 `Reason`。写着OOMKilled就是内存问题，与终止预算无关。

### 4.3 phase超时会累加

`spring.lifecycle.timeout-per-shutdown-phase` 不是整个终止时间，而是**单个phase**的超时。默认30秒。把Bean分到多个phase，最坏情况就按phase数量叠加。两个各20秒的phase，加上 `preStop` 和余量，Pod的预算就接近60秒。

```yaml
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

## 5. Spring Boot内部的终止顺序

### 5.1 phase逆序下走

`SmartLifecycle` 启动时从低phase到高phase，终止时顺序相反。**phase值越大越先停。** 相同值时顺序没有保证。

```mermaid
flowchart TB
  A["K8s: SIGTERM到达"] --> B["phase 2147483647<br/>普通SmartLifecycle Bean最先停止"]
  B --> C["phase 2147482623<br/>Web服务器拒绝新请求并排空在途请求"]
  C --> D["phase 2147481599<br/>Web服务器连接器真正停止"]
  D --> E["phase 1073741823<br/>ThreadPoolTaskExecutor · Scheduler 停止"]
  E --> F["phase 0<br/>普通Lifecycle组件"]
  F --> G["destroy阶段: @PreDestroy、DataSource关闭"]
  G --> H["上下文关闭，进程退出"]
```

| phase | 谁在这里 | 出处 |
|---|---|---|
| `Integer.MAX_VALUE` (2147483647) | 普通 `SmartLifecycle` 的默认值 | `SmartLifecycle.DEFAULT_PHASE` |
| `Integer.MAX_VALUE - 1024` (2147482623) | Web服务器graceful drain | `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE` |
| `Integer.MAX_VALUE - 2048` (2147481599) | Web服务器连接器的启动·停止 | `WebServerApplicationContext.START_STOP_LIFECYCLE_PHASE` |
| `Integer.MAX_VALUE / 2` (1073741823) | `ThreadPoolTaskExecutor` · `ThreadPoolTaskScheduler` | `ExecutorConfigurationSupport.DEFAULT_PHASE`（Framework 6.2+） |
| `0` | 非 `SmartLifecycle` 的普通 `Lifecycle` | — |
| 负值 | 自己指定的最后收尾 | — |

这张表能直接拿来用的结论有三条。

- **默认phase的Bean比Web服务器更早停。** 如果HTTP请求依赖那个Bean，请求还没结束Bean就消失了。只实现了 `SmartLifecycle` 却没有指定phase的后台任务正属于这一类。
- **Web服务器的drain发生在 `MAX - 1024`。** Boot 3.x里是 `WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE`，Boot 4.0把名字移到了 `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE`，值相同。
- **执行器在Web服务器之后。** Framework 6.2把执行器默认phase降到 `MAX / 2`，Boot 3.4及以后就是这个版本。所以Web服务器排空请求时，执行器还活着。这个顺序是刻意设计的。

如果想让自己的后台任务在“Web服务器drain结束之后、执行器关闭之前”运行，phase取 `Integer.MAX_VALUE - 4096` 这种值。要避开 `MAX - 2048`，那是Web服务器连接器真正停止的位置。

### 5.2 Web服务器如何拒绝新请求

Tomcat、Jetty、Reactor Netty在开始drain时，**在网络层**关闭监听socket。之后到来的新连接会被拒绝。正在处理的请求会做完，空闲的keep-alive连接被关闭。同一条keep-alive连接上随后到来的请求可能得不到处理。

也就是说，drain期间应用处于“活着但不接受新连接”的状态。维持这个状态的时间就是 `timeout-per-shutdown-phase`。

### 5.3 readiness为什么挡不住502

终止开始时 `/actuator/health/readiness` 会变成 `REFUSING_TRAFFIC` 并返回503。但那时已经有两件事发生了：控制面把Pod标成terminating，服务器socket已经关闭。探针拿到的是连接被拒绝，或者一个已经没有意义的503。

一句话，**readiness探针判断的是新Pod是否准备好接流量**，**把终止中的Pod从流量里摘掉的是控制面**。想用探针代劳，已经太晚。

liveness则要小心。如果把数据库这类共享依赖放进liveness组，发布中数据库稍微抖动一下，kubelet就会重启容器，正在drain的请求随之断开。

## 6. Web服务器drain覆盖不到的东西

`server.shutdown=graceful` 只等**HTTP请求**。进程里跑的其他事情不在范围内。

### 6.1 执行器默认不等待

`ThreadPoolTaskExecutor` 的 `waitForTasksToCompleteOnShutdown` 默认 `false`，`awaitTerminationSeconds` 默认 `0`。终止时**中断正在执行的任务并丢弃队列。** `@Async`、`@Scheduled`、自建轮询器、批处理都落在这里。

| 配置 | 终止时的行为 | 适用 |
|---|---|---|
| 默认（wait=false, await=0） | 中断执行中任务，丢弃队列 | 丢了也无所谓的工作 |
| wait=true, await=0 | 连队列里的也全部执行 | 队列短、不能丢的工作 |
| wait=true, await=20s | 全部执行，最多等20秒 | 队列短且要确保完成 |
| wait=false, await=20s | 拒绝新任务，执行中的最多等20秒 | 队列长，只需保住执行中的 |

JDBC调用对中断并不敏感。只加上 `awaitTerminationSeconds`，也能大幅减少“工作没做完就死掉”的情况。但它终究是上限，根本的解法是让一个批次不超过这个时间。

### 6.2 后台任务的drain模式

自己跑循环的轮询器和消费者，用 `SmartLifecycle` 做drain。要点有三个：不再开始新工作、当前工作结束时调用 `callback.run()`、并且在这个phase超时之内调用它。

```java
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

@Component
public class OutboxPoller implements SmartLifecycle {

    /** 低于Web服务器停止(MAX - 2048)，高于执行器(MAX / 2) */
    static final int PHASE = SmartLifecycle.DEFAULT_PHASE - 4096;

    private static final Logger log = LoggerFactory.getLogger(OutboxPoller.class);

    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicBoolean draining = new AtomicBoolean();
    private final ScheduledExecutorService poller =
            Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "outbox-poller"));

    @Override
    public int getPhase() {
        return PHASE;
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public void start() {
        running.set(true);
        poller.scheduleWithFixedDelay(this::pollOnce, 0, 500, TimeUnit.MILLISECONDS);
    }

    private void pollOnce() {
        if (draining.get()) {
            return; // 不再开始新批次
        }
        try {
            drainBatch(); // 一次最多100条，最长几秒
        } catch (Exception e) {
            log.warn("outbox poll failed", e);
        }
    }

    @Override
    public void stop(Runnable callback) {
        draining.set(true);
        poller.shutdown(); // 执行中的任务会跑完
        new Thread(() -> {
            try {
                if (!poller.awaitTermination(20, TimeUnit.SECONDS)) {
                    log.warn("outbox poller did not finish within 20s");
                    poller.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                running.set(false);
                callback.run(); // 不调用它就进不到下一个phase
            }
        }, "outbox-poller-stop").start();
    }

    @Override
    public void stop() {
        stop(() -> { });
    }
}
```

如果不调用 `callback.run()`，Spring会等到phase超时，留下一条警告再进入下一个phase。于是每次终止都要耗满超时，后面的Bean也被拖住。

### 6.3 与DataSource的顺序

`stop()` 在 `destroyBeans()` 之前执行。所以**drain期间连接池还活着。** 不要在后台任务的 `stop()` 里关闭连接池，`HikariDataSource` 会在之后的destroy阶段关闭。

`@PreDestroy` 在所有lifecycle stop之后、destroy阶段执行。简单清理够用，但如果要和Web服务器drain对齐顺序，用 `SmartLifecycle` 更可靠。

## 7. 拼成一套

### 7.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 4
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  minReadySeconds: 5
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60   # preStop 10 + Web drain 20 + 后台任务 20 + 余量 10
      containers:
        - name: app
          image: registry.example.com/order-api:1.8.3
          ports:
            - containerPort: 8080
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 10"]
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            periodSeconds: 10
            failureThreshold: 3
```

`maxUnavailable: 0` 加 `maxSurge: 1` 让新Pod就绪之后才删旧Pod。`minReadySeconds` 是新Pod开始接流量后，再多观察一小段是否稳定。它们和502没有直接关系，但能避免新Pod还没准备好就删掉旧Pod的事故。

### 7.2 application.yaml

```yaml
server:
  shutdown: graceful        # Boot 3.4+的默认值，3.3及以前必须显式声明

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState
```

`probes.enabled` 在Kubernetes环境里会自动开启，但想在本地也用同样的路径验证，显式写上更好。readiness组里不放数据库检查是默认值，保持这个默认更安全。

### 7.3 执行器

```java
@Configuration
public class AsyncConfig {

    @Bean
    ThreadPoolTaskExecutor settlementExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(8);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(50);
        executor.setThreadNamePrefix("settlement-");
        executor.setWaitForTasksToCompleteOnShutdown(false); // 拒绝新任务
        executor.setAwaitTerminationSeconds(15);             // 只等执行中的
        return executor;
    }
}
```

队列设短到50，配“只等执行中的”组合。队列很大又开 `wait=true`，终止时为了清空积压很容易超过grace period。

## 8. 验证 —— 确认真的是0

配置读一遍是判断不了对错的。要在发布期间加压并数出来。

```bash
# 1) 一边加压
hey -z 5m -c 100 https://api.example.com/actuator/health/liveness > /tmp/hey.txt &

# 2) 滚动更新
kubectl rollout restart deploy/order-api
kubectl rollout status deploy/order-api

# 3) 看状态码分布
grep -A6 'Status code distribution' /tmp/hey.txt
```

要看的只有四项。

- **分布里502/504是不是0。** 它是间歇性的，得用100并发跑五分钟才看得见。
- **日志里有没有drain区间。** `Commencing graceful shutdown` 和 `Graceful shutdown complete` 之间的时间差就是实际drain时间。
- **退出码是143还是137。** 137就回去看预算和PID 1。
- **之前在途的慢请求是否以200结束。** 这是最有说服力的验证。

```bash
# 终止中Pod的日志
kubectl logs -l app=order-api --timestamps --since=10m \
  | grep -E 'Commencing graceful shutdown|Graceful shutdown complete'

# 退出码
kubectl get pod <terminated-pod> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
```

慢请求这样验证：准备一个要三秒的接口，发出请求后立刻删掉Pod。那个请求以200结束，就说明drain在工作。

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/slow &
sleep 1
kubectl delete pod -l app=order-api --wait=false
wait
```

## 9. 按症状排查

| 症状 | 常见原因 | 确认方法 | 处理 |
|---|---|---|---|
| 发布时间歇性502 | 没有 `preStop` 或太短 | 发布期间并发压测 | `preStop` 10~60秒，留足grace period |
| 固定比例的502持续出现 | `ENTRYPOINT` 是shell form | `/proc/1/cmdline` | 改exec form，或脚本里加 `exec` |
| 每次都是137 | grace period < preStop + drain | `describe` 的 `Last State` | 重算预算 |
| 每次终止都用满时间 | 没调callback、非守护线程残留 | 有没有 `Graceful shutdown complete` | phase超时、清理线程 |
| 批处理跑到一半被切断 | 执行器默认中断 | 日志里的中断痕迹 | wait/await/phase |
| 终止中连接池报错 | 后台任务先关了池 | 终止顺序日志 | `stop()` 里不要关池 |
| readiness是503但流量还在来 | 摘端点归控制面管 | EndpointSlice状态 | 用 `preStop` 争取时间 |
| keep-alive客户端被切断 | LB idle timeout > 服务器keep-alive | nginx、ALB日志 | 对齐两个值 |
| 滚动发布异常慢 | 注销延迟300秒 + 过长的 `preStop` | 发布耗时 | 注销延迟降到30~60秒 |

## 10. 检查清单

- [ ] `server.shutdown=graceful` 是否生效（3.3及以前是否显式声明）
- [ ] `spring.lifecycle.timeout-per-shutdown-phase` 是否比最长请求更长
- [ ] `terminationGracePeriodSeconds` ≥ preStop + phase超时 + 余量
- [ ] 有没有 `lifecycle.preStop`，长度是否匹配路径
- [ ] `ENTRYPOINT` 是否是exec form（用 `/proc/1/cmdline` 确认）
- [ ] readiness与liveness是否分组，liveness里有没有共享依赖
- [ ] 执行器的 `waitForTasksToCompleteOnShutdown`、`awaitTerminationSeconds` 是否符合意图
- [ ] 轮询器、消费者是否用 `SmartLifecycle` drain，phase是否低于Web服务器
- [ ] 后台任务有没有自己关闭DataSource
- [ ] 发布期间的压测是否确认502为0
- [ ] 退出码是否为143（137就复查预算与PID 1）
- [ ] 慢请求在终止过程中是否仍以200结束

## 总结

- **Pod终止有两条路径。** kubelet立刻准备SIGTERM，控制面异步摘除端点。`server.shutdown=graceful` 不会等后者。
- **`preStop` 吸收这段时差。** 它不是停止应用的装置，而是为路由先清理争取时间的装置。
- **PID 1必须收到SIGTERM。** shell form的 `ENTRYPOINT` 会以137结束，连drain都开始不了。
- **预算是preStop + drain + 余量。** grace period要大于两者之和，phase超时是按phase分别计的。
- **Spring按phase逆序终止。** 默认phase的Bean比Web服务器先死，执行器在Web服务器之后死。后台任务放在两者之间。
- **执行器和轮询器默认不等待。** 要用 `waitForTasksToCompleteOnShutdown`、`awaitTerminationSeconds`、`SmartLifecycle` 自己drain。

零停机发布不是一个开关就能完成的事。它是把两个系统的时钟对齐，并为中间那段时差显式预留时间。一次把60秒的预算定好，之后每次发布就不用再数502了。

---

相关文章：[API幂等键实战设计](/zh/posts/idempotency-key-design/)、[Transactional Outbox模式实战设计](/zh/posts/transactional-outbox-pattern/)、[分布式锁实战设计](/zh/posts/distributed-lock-design/)、[API Rate Limiting实战设计](/zh/posts/api-rate-limiting-design/)。
