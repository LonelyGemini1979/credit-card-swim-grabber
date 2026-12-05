# Slot Booking Bot

会员制场馆 / 酒店健身时段的预约自动化工具，基于 Playwright 驱动真实浏览器会话。

> 仅用于个人学习与自动化研究，请遵守目标平台的服务条款，勿用于任何违规场景。

## 功能

- **会话管理**：浏览器 profile 复用、登录态检测、SMS 验证码自动读取、失效自动重登
- **定时预约**：闸门时刻精确触发（毫秒级对时 + fire buffer），支持预热页面 / 预建会话
- **直发下单**：绕过 UI 表单直接调用下单接口（earn-then-optimize：先 UI 验证成功，再抓包固化参数转直发）
- **多目标回退**：按优先级依次尝试多个场馆 / 时段，售罄自动落下一档
- **结果核验**：fail-closed 成功判定（订单 ID + 日期/项目/时间元组全匹配），含核验短信回读
- **状态机与守卫**：权益月度快照、既有订单挡板、确认页独立校验，模糊结果不盲目重试

## 结构

| 路径 | 说明 |
|---|---|
| `src/slot-flow.js` | 预约页交互主流程 |
| `src/slot-fastpath.js` | 定时快路径（预热 → 闸门 → 直发） |
| `src/grab-v2.js` | 多目标回退预约 |
| `src/core/booking-plan.js` | 目标日期/场馆梯队计划 |
| `src/login-bootstrap.js` | 登录 / 会话准备 |
| `src/config.js` | 常量、URL、目标配置 |
| `scripts/` | 启动包装、SMS 取码等 shell 工具 |
| `test/` | 回归测试与 mock 页面 |

## 使用

```bash
npm install
cp .env.example .env          # 填入手机号等运行参数（不入库）

npm run login:prepare         # 首次登录 / 会话准备
node src/grab-v2.js           # 多目标回退预约
node src/slot-fastpath.js     # 定时快路径
```

## 设计要点

- 预约提交前不读订单 baseline（乐观提交），提交后以唯一新订单 ID + 元组匹配严格核验
- 成功判定 fail-closed：HTTP 200 / 页面文案 / 单次点击均不构成成功
- 「单未完成订单」限制的预检与退订流程内建
- 模糊终态先核对核验短信，再决定是否重试

## 测试

```bash
node --test test/
```
