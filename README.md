# QQ 频道分享卡片抓包解析助手（Node.js 零依赖版）

参照 [ccpopy/qq-farm-code-helper](https://github.com/ccpopy/qq-farm-code-helper) 的本机定向 HTTPS 代理 + 系统代理备份恢复 + 临时受信任根证书机制实现，**无需 Rust / 无需编译 / 无需 `npm install`**，基于系统已安装的 Node.js v24 原生模块即可运行。

## 当前适配范围

**目前仅适配 QQ 经典农场「以薯换福」活动，用于获取该活动的分享卡片信息。** 可提取 `gid`、`ark_token`、`ark_biz_param`、活动收购价、作者昵称及发帖内容等字段；其他游戏、活动及卡片类型尚未适配。

## 功能特点

1. **定向抓包与实时解析**：
   - 启动时备份 `HKCU` 系统代理并在 `127.0.0.1:8910` 监听，只对目标 QQ 频道 / 小程序 / 农场域名做 TLS 透明解密，其余流量直连透传。
   - 停止或退出（含 `Ctrl+C` 或异常重启）后自动恢复系统代理并静默移除临时根证书。
   - 4 层解析引擎支持：QQ 频道 Feed JSON、嵌套转义 Ark 卡片 JSON、`qqdocurl` / `mqqapi://` 跳转链接、`Base64 / Hex` `ark_biz_param`（Protobuf `ShareRewardArkClickParam` / JSON / KV）、二进制 Protobuf 响应、WebSocket 消息以及手动粘贴 / HAR 导入。
2. **滚动自动收集 & 智能去重**：
   - 你只需要在 QQ 客户端里打开【QQ经典牧场 / 蜜薯售卖】板块并正常向下滚动浏览，工具会自动提取 `gid`、`ark_token`、`ark_biz_param`、**活动收购价**、作者昵称、发帖内容等字段。
   - 按 `gid` 自动保留最高收购价记录（或按 `gid:ark_token` 去重）。
   - 自动巡检可开启频道自动刷新；列表到底后按设定间隔点击频道列表顶部的“全部”并继续抓取最新帖子（默认关闭，间隔范围 10–1800 秒）。
3. **条件筛选 & 兼容格式导出 `.txt`**：
   - 按收购价区间（如 `>= 400`）、数量上限（如前 N 条）、排序、关键词、是否完整提取等实时筛选。
   - 支持直接导出图 2 兼容文本格式（`gid:ark_token` 纯净版、带 `#` 注释版、自动最佳格式、分享链接、Base64 `ark_biz_param`、单行卡片 JSON）。

## 快速使用

- 双击 `启动助手.bat`（或运行 `npm start`），浏览器会自动打开本地控制台。
- 若遇到异常断电或代理未恢复，双击 `清理代理与证书.bat`（或运行 `npm run cleanup`）。
- 运行自动化测试：`npm test`
