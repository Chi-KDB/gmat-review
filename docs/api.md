# 命令行和本机接口

[返回项目首页](../README.md) · [使用指南](guide.md)

## CLI

命令在项目根目录运行，启用与网页相同的 Python 环境。`--db PATH` 位于子命令之前，也可用 `GMAT_DB` 设置。

~~~sh
python -m gmat_review serve --lan
python -m gmat_review inbox
python -m gmat_review scan
python -m gmat_review scan --path /absolute/path/to/inbox
python -m gmat_review scan --sample
python -m gmat_review status
python -m gmat_review status imp_ID
python -m gmat_review status draft_ID
python -m gmat_review retry imp_ID
python -m gmat_review retry imp_ID --replace /absolute/path/to/image.png
python -m gmat_review draft draft.json
python -m gmat_review draft - < draft.json
~~~

数据命令将 JSON 写入 stdout。参数或服务错误返回非零并将错误 JSON 写入 stderr。扫描结果中的单项识别失败在 `items` 或 `errors` 中报告，同批次其余截图会继续处理。对已存在的 OCR 草稿提交建议前，先查询其 ID 和版本。`--sample --path` 可将临时目录里的截图标记为样例。

## 草稿结构

提交新的结构化题目时填写 `importIds` 和 `data`。如需给某个已有草稿提议修订，再填写 `draftId` 与 `version`，它们来自 `status draft_ID`。一条导入可以关联多个草稿，同一草稿也能关联多张截图。

| 字段 | 用法 |
| --- | --- |
| `data.subject`、`type`、`format` | 科目为 `Quant`、`Verbal` 或 `DI`，不能可靠推断时科目、题型和知识点可留空。`format` 取 `single`、`multi`、`blanks` 或 `unknown`，审核后可发布单选。DI 可填写 `optionCount`。 |
| `data.front.stem`、`options` | 原英文与按题图顺序排列的 `{ "id": "A", "text": "…" }`。A 至 L 的 ID 须唯一。原题黑体用 `**…**`，公式用 `\(...\)` 或 `\[...\]`。 |
| `data.front.material` | RC 使用完整的共用文章。各小题采用一致正文，发布时重新使用同一材料 ID。 |
| `data.expectsFigure`、`data.front.figures` | 图片用 `kind: "image"`、`alt` 和 `crop`，或用已存在的 `assetId`。表格用 `kind: "table"`、`title`、`headers` 和 `rows`。表头、单位和图例随正面核对。 |
| `data.answer` | 参考答案用 `optionId`、`kind` 和 `evidence`。`screenshot` 用于原图标记，`official` 用于可查的官方依据。Agent 推导写入 `suggestedOptionId`。 |
| `data.review` | 可填写 `officialExplanation`、`agentSuggestion`、`topic`、`source`、`difficulty`、`firstChoice`、`logic`、`quickMethod`、`cues`、`transfer` 等有依据的字段。OCR 读出的文字按原文保留。没有证据的个人用时和原始思路留待用户确认。 |
| `data.checks` | 用 `{ "note": "请核对指数或答题反馈", "resolved": false }` 标明不确定项，交由用户审核。 |

参考 [Agent JSON 样例](../examples/agent-draft.json)。同一图已经通过 OCR 生成草稿时，优先补上 `draftId` 与 `version` 作为建议。将样例中的 `imp_REPLACE_ME` 替换为 `warehouse-chart.png` 的真实导入 ID。`crop` 的 `x`、`y`、`width`、`height` 是原图方向校正后的像素坐标，`importId` 必须属于关联截图。省略 `sha256` 时使用该导入的当前截图。

## 答案证据与个人字段

标准答案须有明确的原图或官方证据。直接上传、Inbox 扫描与重试共用 OCR 评估，题面完整且有明确答案反馈时自动发布单选。只有版本 1、单来源且无修订建议的未编辑 OCR 草稿可在重试时自动更新。多选和多空的数据库状态仍为 `review`，界面放在暂存区。仅显式配置 `GMAT_OCR_URL` 或在个人库开启 Antigravity 时允许补充外部识别，前者优先，题面可靠而只缺答案依据时仍不外发。外部答案只存为建议。存在疑点时由用户核实。对颜色、勾叉等视觉标记写明具体出处。推导选项和解析分别保存为 `suggestedOptionId` 与 `agentSuggestion`，人工验算后可在界面选择 `verified_solution` 并填写依据。提交的核对标记统一回到待审核。

Antigravity 开关使用数据库设置 `antigravity`，新库默认关闭。开启时发布个人新题会在同一事务写入 `ai_reviews`，由网页服务后台取出执行，旧题仅在用户按题请求后加入。题面修订会使过期结果失效。生成解析只传本题题面、科目题型、相关材料、必要图表和答案字母。不得将笔记、判分依据、作答记录或数据库交给 CLI。AI 输出独立于标准答案、个人笔记和 Agent 草稿。回归测试使用新临时库、模拟 CLI 和自拟截图，勿用个人库备份做联网测试。

原图按字节哈希去重。不同字节但题干、选项和顺序、材料、图表及答案完全一致且唯一匹配时自动关联。选项换序列为疑似重复。其余疑似重复需要人工比较英文题干、选项、材料与图表。关联重复题时使用已有题目 ID。常规重试沿用原导入 ID，更换文件会增加一个截图版本。更新建议单独保存在 `proposal`，经用户审核或用户授权逐题核实原始出处后才写入草稿，已发布题目可在原 ID 下应用修订。个人复盘及尝试记录独立保存，应用题面修订时沿用现有记录。较旧草稿版本会收到 `409`，需刷新后继续编辑。

## 本机 API

界面和客户端提交 JSON，接口位于 `http://localhost:8765/api` 下。

| 入口 | 请求与主要响应 |
| --- | --- |
| `GET /settings`、`PUT /settings` | 读取或设置 `inbox`。空路径恢复默认。 |
| `GET /ai`、`PUT /ai` | 读取设置，或提交 `{"enabled":true}`。返回 `enabled`、`available` 和 `model`。`available` 表示找到可执行文件，登录与额度在调用时验证。 |
| `GET /cards/:id/ai`、`POST /cards/:id/ai` | 提交过答案后读取或用 `{}` 排队生成，未作答返回 404。状态为 `none`、`queued`、`running`、`ready`、`failed`。重复排队沿用现有任务，重新生成失败时 `review` 保留上一次成功结果。 |
| `POST /imports/upload` | 提交 `name`、`contentBase64`，可选 `subject` 和 `sample`。返回 `item`、`duplicate` 和 `issues`。`item.drafts` 提供 `format`、当前最关键的一项 `issues` 和已入库条目的 `questionId`。字节匹配或整图关联已有题时 `duplicate` 为真。 |
| `POST /imports/sync` | `{ "sample": false }`。返回 `directory`、`items` 和 `errors`。`items` 含导入 `id`、`status`、`existingStatus` 和 `drafts`。重复匹配沿用已存在的 ID。 |
| `GET /imports/:id`、`POST /imports/:id/retry` | 读取原始 OCR 与截图版本，或用 `{}` 重试。可带 `replacement`，含 `name` 和 `contentBase64`。 |
| `POST /drafts`、`GET /drafts/:id` | 新建 Agent 草稿、提议修订或读取审核模型。新草稿返回稳定 `id` 和 `version`。审核模型的 `matches` 每项含已有题的 `answer` 和题面差异数组 `differences`（`stem`、`material`、`options`、`optionOrder` 或 `figures`），仅供核实页比对。 |
| `PUT /drafts/:id` | 提交 `{ "version": 1, "data": {…}, "importIds": […] }`，返回更新后的草稿、版本和待核对项。 |
| `POST /drafts/:id/publish` | 提交 `version`。遇到疑似重复时可由用户提交 `decision: "keep"`，或 `decision: "link"` 与 `questionId`。成功返回 `draftId`、`questionId`、`status` 和 `version`。 |
| `GET /home?scope=personal` | `candidates` 按入库倒序，含 `id`、`subject`、`type`、完整轻量 `history` 和最近一次 `last`。与 `/library?activity=1` 一致，历史仅含 `submittedAt`、`correct`、`elapsedMs`、`tags`，按提交时间倒序，同一毫秒后写入的在前。未做题返回空数组和 `last: null`。`pendingCount` 不含仅暂存多选、多空的导入。 |
| `GET /library?scope=personal` | 传 `searchable=1` 返回完整题干 `stem` 和含题干、选项、材料和来源的 `searchText`。题型判断仅使用科目、原题型、知识点和独立题干。个人 Verbal 题在本机索引中 ID 与题干指纹匹配时另带主机制 `mechanism`，供独立筛选。其他请求的 `stem` 仍为前 280 字符。传 `activity=1` 附带不含任何答案选项的 `history` 供统计。 |
| `GET /cards/:id/explanation` | 做过的题可单独回看 `answer`、`officialExplanation` 与 `agentSuggestion`。未作答返回 404。 |
| `GET /queue?scope=personal`、`GET /cards/:id/front` | 队列返回 `ids`，传入 `includeRc=1` 另返回队列内的 RC 题目 ID `rcIds`，`includeSubjects=1` 附加 `subjects`，按题目 ID 映射科目。题面返回 `id`、`stem`、`options`、`material`、`figures`。`figures` 只引用已审核素材或含单位的结构化表格。 |
| `POST /cards/:id/submit` | 提交 `attemptId`、`optionId` 和 `elapsedMs`。返回 `attempt`、`answer`、`review`、`history` 及计数。相同尝试 ID 和选项重复请求沿用首次判分和用时。 |
| `PATCH /attempts/:id` | 提交 `{ "tags": ["超时"] }`。写入该次自评并返回记录。 |
| `GET /cards/:id/notes`、`PUT /cards/:id/notes` | 题库页读写个人复盘。更新时传 `version` 与 `review`，页面用最近读到的 `reviewVersion`。`review` 可只传有变化的字段。遇到 409 先读最新版本，不同字段合并，同一字段交给用户选择。 |

处理状态使用 `pending`、`processing`、`review`、`published`、`duplicate` 和 `failed`。结构或发布校验使用 `422`，版本或重复确认使用 `409`，不存在的记录使用 `404`。练习页应先读取队列和题面，提交成功后使用返回的解析与历史。OCR 文本和原始截图由导入审核页读取。
