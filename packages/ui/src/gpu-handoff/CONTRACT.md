# GPU handoff panel

`GpuHandoffPanel` 放在本地主会话的 Composer 上方。调用方以工作区身份和 session 为 React key，权限由 Host 及本机助手复核。仅显示本会话的阶段和运行时长，另一个会话仅显示占用。手机只读，断线不沿用旧状态执行操作。轮询结果仅作展示，禁止写入会话索引或推理队列。
