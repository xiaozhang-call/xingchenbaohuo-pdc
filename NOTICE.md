# 说明

这个仓库不是我原创的，是从 `teleagent-dashboard` 转过来的，名字改成了 `xingchenbaohuo-pdc`。

## 来源

仓库里的提交作者都是 GitHub 上的 TimerDev，我只是把内容镜像过来。README 里原来写的克隆地址 `TimerDev/teleagent-dashboard` 现在打开是 404。

`lib/login.js` 开头的注释说，登录流程移植自社区逆向的 teleagent-keepalive v1.3.0；`server.js` 说参考了 muyicn/ctyun-dashboard 的架构。也就是说这条链上的代码不止一个人写的。

## 授权

仓库里没有 LICENSE 文件，原作者没声明许可。按默认规则就是保留所有权利，我不能替人授权，也不会给它挂一个 MIT 或 Apache。要再分发、商用或者二次发布，得先找到原作者。

## 它在做什么

- 用你的账号密码登录 TeleAgent，自动过滑块验证码，换 `operationToken`。
- 之后每 5 分钟发一次心跳并换票，让平台认为云电脑一直有人用；实例关机或排队时会自己调 `instance/start` 拉起。
- 调的都是没公开的接口，平台随时能改。

这类自动化通常违反平台服务条款，可能导致账号被限制或封禁。用不用、怎么用，风险自己承担。

## 部署时注意

- 面板密码一定要设，尤其别直接暴露在公网或隧道后面。
- `data/` 里有 JWT、加密后的密码和密钥，能读这个目录就等于能解出密码。
- 建议在外面再加一层认证，比如 Cloudflare Access，origin 只绑回环地址。
