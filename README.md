# dsh-archived-digest · 工作记忆

把**已归档的会话**压缩成一条条记忆和可复用技能，统一存放管理；再可选地回收那些日志占用的磁盘空间。自动清理可以整个关掉，也可以手动挑选要提炼哪几个归档会话。

DSH 的归档只是把会话从列表里收起来——日志文件仍然完整躺在 `$DSH_HOME/sessions/` 下，一条都不少。本机实测：**77 条归档会话占 411 MB**，其中绝大部分是重复的流式 chunk、工具结果、推理块，以及每一轮都被重新注入的环境说明。这些内容对后来的会话毫无价值，但它们一直占着磁盘，而且在归档列表里堆成一片噪音。

这个插件做的事很直接：把每个归档会话读一遍，只留下值得留的部分（结论、决策、坑、可复用的做法），写成人类和 agent 都能读的 markdown，然后把日志删掉。**提炼在前，删除在后**，顺序在代码里是强制的。

## 记忆层：事实、时效、主题

逐会话的摘要够用来"留个记录"，但不够用来"回忆"：77 个会话就是 77 段各自讲一角的文字，而真正想知道的是「这个项目我到底知道些什么」。

所以提炼之后还有一层，参考了社区里已经跑通的做法：

- **事实级写入（mem0）**——把每个会话的结论拆成一条条事实，逐条决定 `ADD / UPDATE / NOOP`。同一件事换个说法说是 **UPDATE**（旧结论标 `validUntil` 退役，不删），一模一样是 **NOOP**（只刷新 `lastSeenAt`），只有新话题才 **ADD**。这样纠正过的结论不会和错误的旧结论并排躺着。</br>参考：[mem0 的 ADD/UPDATE/DELETE 抽取管线](https://github.com/mem0ai/mem0)
- **时效而非覆盖（Zep/Graphiti）**——退役的事实保留 `validUntil` 和 `supersededBy`，所以"八月时我们以为是什么"仍然答得出来。</br>参考：[Zep: A Temporal Knowledge Graph Architecture for Agent Memory](https://arxiv.org/abs/2501.13956)
- **主题聚合**——事实按主题聚成尽量少的几块，每块正文里的每个条目都带 `^f00012` 这样的出处，可以追回产生它的会话。整合是**幂等**的：主题是事实的纯函数，跑两遍不会变成两份。

聚合这一层有两个坑，都靠能在真实台账上跑的数字才发现：

1. **拿候选事实去和「簇里所有成员拼起来的长文本」比相似度是自毁的**。候选只有一句话，而簇的文本随成员增加而变长，共享词占比反而下降——簇越大越难加入，正好反了。改成**最近成员（single-linkage）**：一个事实只要和簇里任何一条足够像就算同一主题。修前实测 `127/156` 个主题只含一条事实，等于没聚合。
2. **光靠字面相似度根本跨不了会话**。事实来自不同会话时，讲同一件事也常常不共享任何字：「碰撞体穿透」vs「ShipHullCollision 扫掠」的字面重合远低于任何阈值。所以每个事实还带一个**主题名（subject）**——由该会话记忆的标题给出——同一会话的事实天然同主题；老台账里没有主题名的事实会在整合时用标题回填一次。修后同一台账是 `188/188` 个事实进入多事实主题、共 7 个主题。

跑 `node scripts/clustermetric.mjs` 可以直接在真实 `facts.json` 上打出聚类分布——区分「在聚合」和「没在聚合」只能靠这个数。

相似度用的是免 embedding 的混合度量（拉丁词 Dice + 中文**单字** Dice）。这里踩过一个坑：最初用中文二元组，结果是「日志要先按 magic 切帧」和「日志需要按 magic bytes 切帧」只得了 0.33——人类的同义复述被判定为不同事实。换成单字集合后同一对是 0.77，而不相干的两句稳定在 0.05 以下。阈值因此落在 0.5（合并）与 0.3（聚类）这两个空档里。

## 它产出什么

```
$DSH_HOME/archived-digest/
├── memories/          # 一个归档会话 → 一条记忆 <slug>.md
│   ├── <slug>.md
│   └── index.json
├── skills/            # 可复用的做法 → 一个技能 <name>/SKILL.md
│   ├── <name>/SKILL.md
│   └── index.json
├── facts.json         # 事实台账（含 validUntil 历史）+ 聚合出的主题
├── trash/             # cleanupMode=trash 时的回收站
├── state.json         # 哪些提炼过 / 失败过 / 清理过
└── settings.json      # 面板里的设置（唯一真相）
```

技能同时**发布一份**到 `$DSH_HOME/skills/<name>/SKILL.md`——这是技能中心和 agent 技能目录扫描的位置。只写在插件自己的目录里，技能就只会在本面板里可见，agent 永远加载不到（这个缺口在开发时抓到并补掉了，见 `scripts/mirrortest.mjs`）。发布失败（比如同名技能是你手写的）不会覆盖对方的文件，面板里会标成「同名技能已存在，未覆盖」。

## 面板

左侧栏多一个「工作记忆」入口（`order: 12`，在 github-manager 之后），六个标签页：

- **总览** — 归档条数、磁盘占用、提炼进度、自动开关状态、最近几次跑批记录，以及**一面主题卡片墙**（见下方「主题卡片墙」一节）。
- **会话** — 一列所有归档会话，带状态徽章（待提炼 / 已提炼 / 已清理 / 失败 / 缺失 / 已固定）。前有复选框，可以手动勾选要提炼哪几个；顶部有「全选待提炼」「提炼所选」「归档所选」。
- **记忆中心** — 主题、事实、记忆三张表其实是同一个库的三个视图，所以合成一页，用分段开关切换；顶部是「一键整理」和刷新。主题档带检索框，条目里的 `^f00001` 出处可以追回会话；事实档带「显示已失效」与逐条「忘记」（唯一会真正删行的操作，会二次确认）。
- **进行中** — 未归档的实时会话（见下节）。每行显示水位线 `lastSeq`、待提炼字节数，带「只读」徽章；可以整批提炼，也可以只提炼某一条的**新内容**。
- **技能** — 已提炼的技能，标注是否已发布到技能中心。
- **设置** — 那些开关，改完即存。页面底部有两个折叠区：**维护**（一键整理、技能合并选项、上次整理前后的报告）与**规则**（治理层，未裁决冲突排最前，四个裁决按钮只记录不删除；规则列表带状态徽章与「确认生效 / 停用」）。这两块都是低频操作，收进折叠区才不至于把标签栏撑长。

## 主题卡片墙

总览页只有一面墙：**一个主题一张卡，按事实数从多到少**。它是这个库最好的自画像——你长期在做什么，一眼就能看出来；点开卡片则回答「这个主题里到底有什么」。

**为什么不是三维词云。** 上一版总览里放的是 3D 词云加时间轴，两个都被拿掉了。词云的问题不在实现而在语义：它把「记忆」画成星点，位置只表示聚类、字号只表示分量，读完不知道任何一条内容；而要做成跟手的三维场景，就得每帧重算布局（实测 120 个词单次 `397 ms`，帧预算 `16.7 ms`，`2.5 fps`），于是它唯一的用途变成了截图。主题卡走的是反方向：**同样的数据，直接给名字和条数**，不需要解释怎么看。

**默认显示 5 条，其余折叠。** 一个主题可能有几十条事实（真实库里最多的主题有 `27` 条），全展开会把整面墙拉成一列，反而找不到第二个主题。所以每张卡先给 `5` 条（`const WALL_FACTS = 5;`），下面是一个「还有 N」按钮，点开才铺满；展开状态按卡片独立记录（`expanded[row.id]`），所以点开一张不会连累别的卡。

**卡上有三件事。** 主题名与条数、一条按 `kind` 配比的横条（决策/事实/待办各占多少，颜色与记忆中心的徽章一致）、以及那 5 条的核心文本。条目里的「在记忆中心查看」会带着这条事实跳到记忆中心的事实档并定位——墙负责「有什么」，记忆中心负责「这一条的全部」。

**折叠不是分页。** 没有第 2 页、没有「加载更多」：按钮点一次就显示该主题的全部条目，再点别的卡不受影响。分页会让人永远只看前 5 条，而这里的目的恰恰是「想看就一次看完」。

## 设置

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `autoEnabled` | `true` | 后台自动提炼总开关。**默认开启**：只在有新会话时按间隔跑，每次最多 `autoMaxPerRun` 个 |
| `autoIntervalMinutes` | `30` | 自动跑批间隔 |
| `autoMaxPerRun` | `3` | 每次自动跑批最多提炼几个会话（串行，避免抢你交互的 token） |
| `autoRetryFailed` | `true` | 失败过的会话下次是否重试。**瞬时失败永不放弃**（只按退避等），见「失败与重试」一节 |
| `cleanupMode` | `'off'` | 提炼成功后怎么处理日志：`off` / `logs`（只删 `.zstd`）/ `dir`（删整个会话目录）/ `trash`（丢回收站） |
| `cleanupMinAgeDays` | `7` | 只清理**日志 mtime** 超过这么多天的会话 |
| `extractSkills` | `true` | 是否顺带提炼可复用技能 |
| `extractFacts` | `true` | 是否把结论拆成事实行进台账（去重/可被取代） |
| `autoConsolidate` | `true` | 提炼后是否自动重算主题 |
| `captureLiveSessions` | `true` | 是否也提炼**未归档**的实时会话（见下节），默认开 |
| `liveMaxPerRun` | `2` | 每次自动跑批最多提炼几个实时会话 |
| `liveSettleSeconds` | `90` | 实时会话静默多少秒后算结束 |
| `selfCheckMergeSkills` | `true` | 整理时是否合并近义技能；默认开，被合并的那个归档到 `skill-trash/` |
| `retireDelegationMeta` | `true` | 整理时是否撤下「只讲委派协议本身」的元技能（见「撤下协议复述」一节）。**加载过的永不撤** |
| `mirrorQuota` | `true` | 整理时是否按配额收缩 `$DSH_HOME/skills` 镜像目录（只动镜像，不动本地库） |
| `mirrorMaxVisible` | `120` | 镜像目录里最多保留多少条「每轮可见」的技能 |
| `mirrorRecentDays` | `30` | 最近这么多天产出的技能自动保留，不看加载记录 |
| `autoRecall` | `true` | 每轮按当前提问自动检索并注入历史结论（见「自动召回」一节） |
| `autoRecallMinChars` | `6` | 提问短于这个长度就不自动检索（「继续」「好」这类不需要翻历史） |
| `autoRecallMaxChars` | `1400` | 注入块的字符预算，超出按行边界截断 |
| `standingInject` | `true` | 每轮把「用户说过的规范」作为常驻段注入（见「常驻规范」一节）。**默认开启**：这就是「规范不随压缩消失」的那一半 |
| `standingMaxChars` | `700` | 常驻段的字符预算，超出先丢软约束并明写「还有 N 条未列出」 |
| `retentionEnabled` | `true` | 分级回收总开关（见「分级回收」一节）。**默认开启**：它只改列表和本地文件，不花模型额度 |
| `retentionColdDays` | `3` | 闲置这么多天先打「冷会话」标记（只做记录，不动任何东西） |
| `retentionArchiveDays` | `7` | 闲置这么多天自动归档（从侧边栏的活跃列表里退到归档） |
| `retentionDigestDays` | `3` | 归档这么多天后自动提炼它的记忆 |
| `retentionPackDays` | `7` | 提炼完再等这么多天仍没恢复，就打包压缩（可随时恢复） |
| `retentionQuietMinutes` | `10` | 最近这么多分钟内还在写的会话不参与判定（正在用的不能算闲置） |
| `retentionIntervalMinutes` | `120` | 分级回收自己多久检查一次（与提炼的跑批完全独立）。6 小时太慢：473 个待归档 ÷ 每轮 40 × 6 小时 = 侧边栏还要难用三天 |
| `retentionMaxPerRun` | `40` | 一次最多挪动多少个会话（真库首跑算出 472 个，没有上限会把侧边栏一次改写掉） |
| `autocommitEnabled` | `false` | 往你的仓库写提交不能是「装完才发现」，所以默认关；打开后每个活跃会话一条 git 链 |
| `autocommitDryRun` | `false` | 只记录会写什么，不动仓库 |
| `autocommitMessageLlm` | `true` | 标题先由改动生成，模型可以改写它，但正文与 trailer 永远来自实际 diff |
| `autocommitTickSeconds` | `30` | 检查间隔；每次检查都会重读开关 |
| `autocommitAutoInit` | `true` | 会话的工作目录不是仓库时自动 `git init -b main` 并写一份最小 `.gitignore` |
| `autocommitActiveMinutes` | `180` | 只快照最近三小时内有动静的会话——快照不是给整个磁盘做的备份 |
| `autocommitMaxSessions` | `6` | 一轮最多处理几个会话，避免一个 tick 里连开十几条 git |
| `autocommitCompileEnabled` | `false` | 提交前先编译：跑编译器是对用户机器的副作用，默认关 |
| `autocommitCompileCommand` | `''` | 编译命令（在会话目录里执行），留空时即使开关打开也不跑 |
| `autocommitCompileTimeoutSeconds` | `180` | 编译超时，夹在 10–1800 秒；超时按失败处理并进入冷却 |
| `autocommitMinMinutes` | `10` | 间隔下限：改动很密时会收缩到这里 |
| `autocommitMaxMinutes` | `60` | 间隔上限：闲着的时候最多等这么久 |
| `autocommitWritingMinutes` | `2` | 写入冷却：还在写文件的会话先不动 |
| `autocommitCompileMinutes` | `15` | 编译失败冷却：只有开发者能修好它，到点再试 |
| `autocommitUnchangedMinutes` | `10` | 无改动冷却：树一变就醒，不靠钟 |
| `autocommitSnoozeMinutes` | `30` | 弹窗里「延后」一次推后多久 |
| `autocommitNotify` | `true` | 提交落地时在面板右下角弹一次提示（一次提交只弹一次） |
| `selfCheckPurgeTrash` | `false` | 整理时是否清空回收站 |
| `maxSourceChars` | `14000` | 送给模型的原始转录上限（从尾部往前截，结论在尾部） |
| `maxTokens` | `2400` | 模型输出上限 |
| `provider` / `model` | 空 | 提炼用哪个模型；面板里是**和对话框同一份清单**的下拉，留空 = 按目录顺序全部依次尝试 |

三处需要强调：

**自动提炼默认是开的。** 只在有新会话时按间隔跑，每次最多 `autoMaxPerRun` 个——但积压超过 24 个时批量自动放大到 8 个，否则清理一次历史要等几十个小时。

**`cleanupMode` 默认 `'off'`。** 提炼完不会自动删任何东西，直到你显式选一种清理模式。即使选了，也只会动**已经有记忆落盘**的会话——没有记忆的会话会被拒绝（`NOT_DIGESTED`），除非走强制路径。

**`captureLiveSessions` 默认是开的。** 见下节。

## 失败与重试：为什么 185 个会话一直没被提炼

自动跑批有一个比「没扫到」更隐蔽的失败模式：**扫到了、也试过了、然后被永久拉黑**。本机实测 `state.json`：`digested 396 / skipped 21 / failed 215`，491 个会话目录里 `failed: 185`——每个会话都被尝试过，问题是失败之后再也不碰。

**根因是把「路由次数」当成了「运行次数」。** 一次提炼会在 fallback 链上依次试最多 4 条路由，而 `recordFailure` 记的 `attempts` 是**试了几条路由**。`needsDigest` 却拿它跟「最多重试 3 次」比 → **一个晚上的网络故障就等于 4 次失败**，第二天 151 个会话集体出局。失败码分布印得清清楚楚：`TRANSPORT 151（全部 attempts=4，"Connection error."）`、`INVALID_REQUEST 42`、`TIMEOUT 13`、`PARSE_FAILED 8`、`NO_LLM 1`。

现在按**失败的性质**分三类处理（`lib/digester.js`）：

| 类别 | 失败码 | 行为 |
| --- | --- | --- |
| 永久 | `NO_LOG` `EMPTY_SOURCE` `PARSE_FAILED` | 不再尝试。重试只会白烧 token（`PARSE_FAILED` 是「模型用散文回答」，不是「回复太长」） |
| 请求 | `INVALID_REQUEST` | 重试到第 6 次（`REQUEST_MAX_RUNS`）为止——这是内容或参数问题，给几次机会证明它不是偶然 |
| 瞬时 | `TRANSPORT` `TIMEOUT` `NO_LLM` `NO_ROUTE` `NO_SERVICE` `EMPTY_OUTPUT` `MAX_TOKENS` `TRUNCATED_REPLY` `SERVER` `INTERNAL` `RATE_LIMIT` `BUSY` | **永不放弃**，只按 `retryDelayMs` 退避等待（15 分钟起，翻倍，封顶 6 小时；`RATE_LIMIT` 单独 60 秒起） |
| 余额 | `QUOTA` `ACCOUNT_QUOTA` `NO_CREDIT` `BILLING` | 固定 6 小时后退避重试，**永不放弃**——充值就该复活 |

`state.json` 里另记一个 **`runs`**（真跑了几晚），与 `attempts`（今晚试了几条路由）分开。旧记录没有 `runs` 时按 `attempts` 当 run 计，所以升级不会让老会话凭空复活成无限重试。

**效果**：修复后在真库上重新计算队列，可提炼会话从「0」变成 **192 个**（`TRANSPORT 143` / `INVALID_REQUEST 37` / `TIMEOUT 11` / 从未跑过 1）。这一条有 `scripts/retrytest.mjs`（15 项）与 `scripts/retry-mutate.mjs`（12 个变异）双侧钉住——包括「旧形状的失败记录仍会被拾起」「退避有上限，`runs: 40` 也不会等成无限长」「余额不足跑 99 次也不出队」。

### 队列修好之后，提炼仍然是 0 成功：缺的是一个请求头

把 192 个会话放回队列之后，实测结果还是「一个都没提炼成功」。抓当次运行的 `attemptLog` 才看清：**四条路由同时不可用，而且失败原因各不相同**。

| 路由 | 返回 | 这条路由需要什么 |
| --- | --- | --- |
| `deepseek-official` | `QUOTA: Insufficient Balance` | 充值 |
| `deepseek-account` | `ACCOUNT_QUOTA: Insufficient Balance` | 充值 |
| `amd` | `RATE_LIMIT: 429 Model is at capacity` | 等几秒 |
| `opencode-go` | `INVALID_REQUEST: 400 MissingSessionID` | **带 `x-opencode-session` 请求头** |

最后一行是代码能修的：`@earendil-works/pi-ai` 的 opencode provider 会把 `options.sessionId` 变成这个头，而 `dsh-llm-pi-ai` 确实在透传它。插件从来没有传过——注释里写的理由是「归档会话没有 live session，拿不到路由」，可 `extractDigestSource` 的返回值里本来就有 `sessionId`。补上这一行之后，**当次运行 4 个成功、1 个失败，记忆从 396 涨到 404**。

### 「不是 JSON」有两种，处置相反

`PARSE_FAILED` 现在是「模型用散文回答」，永久不再尝试——这是对的。但真机上 10 个 `PARSE_FAILED` 里有 6 个是**回复被截断**：面板里的原文停在 `{"title":"修复 dsh-archived-digest ...` 这种字符串中间。它不是模型不听话，是预算不够。

所以解析失败先做一次结构判定（`looksTruncated`：走一遍文本，跟踪括号深度和字符串状态，末尾还有未闭合的就判为截断；字符串里的 `}` 不算数，所以这不是括号计数）。截断的回 `TRUNCATED_REPLY`，进瞬时类：**把转录减半再试一次**，仍不行就等下一轮；真散文仍然 `PARSE_FAILED`，一次都不再试。

历史记录只能部分补救：`state.json` 里的样本被我们自己截到 4,000 字符，于是「很长的合法回复」和「真的被截断」长得一样。`scripts/reopen-truncated.mjs` 因此默认只放回**样本没被截到上限**的记录（这种才是可证的），另一批要显式加 `--include-capped`。本机实测：可证 0 个，不可判 6 个——我把 6 个都放回了，代价是每个最多一次调用，失败会按新分类重新归档。

### 两个意思相反的失败码

`QUOTA` / `ACCOUNT_QUOTA` 与 `RATE_LIMIT` 都被上游叫作「失败」，但对重试策略的含义正好相反：前者等一分钟再来还是没用（要充值），后者等一分钟就好了（上游原话就是「请 7 秒后重试」）。所以：

| 类别 | 失败码 | 退避 | 会不会被放弃 |
| --- | --- | --- | --- |
| 余额 | `QUOTA` `ACCOUNT_QUOTA` `NO_CREDIT` `BILLING` | 固定 6 小时 | **永不**——充值就该复活 |
| 限流 | `RATE_LIMIT` | 60 秒起翻倍 | 永不 |

### 提炼模型：问对话框要清单，不要自己另猜一份

面板上的模型下拉不是插件自己的判断，而是 `ctx.get('sessionController').modelCatalog()`——**聊天输入框旁边那个选择器用的就是这一份**。以前插件走的是 `llm.listProviders()`，然后每个 provider 只取**第一个**模型、最多 4 个 provider：这台机器上正好是「两个没余额、一个被限流、一个 400」，而可用的模型就排在第四个 provider 的第二行，谁也没去看它。

两处一起改才成立：

- **清单**：`modelCatalog(ctx, llm)` 优先问 `sessionController`；没有它（无头、测试）才退化成 `llm.listProviders()` + 每个 provider 的**全部** `listModels()`，再不行才 `listConfigurableProviders()` + `discoverModels()`。读不出来的 provider 进 `failures` 显示在面板上，不静默丢掉。
- **路由**：`routeCandidates()` 去重键是 `provider|model`。旧代码用 `out.some((route) => route.provider === providerId)`，于是同一 provider 的第二个模型被当成重复项扔掉——**「没有可用模型」这个假象是去重写错造成的**，不是上游没模型。

顺序也讲清楚：先 pinned（面板里选定的那条，哪怕目录里查不到也排第一），再按目录顺序铺开全部模型；上限 `DEFAULT_ROUTE_LIMIT = 24` 是防重试风暴的护栏，不是候选短名单。

`scripts/hosttest.mjs` 里 10 条断言 + `scripts/catalog-mutate.mjs` 的 8 个变异钉住这些承诺（「目录来自 composer 而不是二手信息」「单 provider 多模型不被裁成一个」「目录里没有的 pinned 仍先试」「没有 composer 时仍列出全部模型」）。


### 让链自己学：谁刚答过、谁没余额

`lib/route-health.js` 记四件事：最近成功的路由、最近被拒的路由（余额 6 小时）、最近 429 的路由（一分钟）、最近 5xx 的路由（两分钟）。`completeWithFallback` 先问它要顺序，再逐条尝试。规则都是可解释的：刚答过的排前面；余额被拒的排后面直到暂停过期；429 排后面一分钟；**5xx 排后面两分钟**——`DeepSeek Messages request failed (502)` 说明这条路现在坏了，但两分钟后可能就好了，把它按「永久失败」写死六小时是过度反应。**什么都不丢**——顺序变了，链没变短。

代价边界写清楚：`health` 只影响顺序，不影响「试不试」。钱一充回来，下一轮就自己用上了，不需要重启。
## 排空：队列长的时候，等待没有意义

定时任务的间隔是为了「不要让后台一直跑」。可当队列里躺着 175 个会话、每轮只取 2 个时，这个理由就反了：**按时等，等于永远追不上**。实测数字：`livePending 175`，`liveMaxPerRun 2`，30 分钟一轮 = **44 小时**才轮完，而这 44 小时里新会话还在增加。

所以调度策略被拆成一个纯函数 `planSchedule()`（`index.js`），它只看队列、不看时钟：

| 输入 | 输出 | 含义 |
| --- | --- | --- |
| `backlog = pending + livePending` | `drain` | 积压 ≥ `DRAIN_MIN_BACKLOG`（24）时为真 |
| `pending` | `archive` | 积压够长时至少取 8 个（`max(autoMaxPerRun, 8)`），否则就是设置里的值 |
| `livePending` | `live` | 同上，至少 8 个 |
| 剩余量 | `again` | 这一批跑完还剩 ≥24 个 → 立刻跑下一批，不等间隔 |

两个要点。**一是不缩水**：阔批只会变大，不会把用户配的 20 缩成 8——`max()` 只在需要时扩大。**二是间隔闸门的位置**：它被挪到「先数积压」之后——`if (!plan.drain && … < every) return;`。先后顺序就是策略本身：先问「值不值得等」，再决定等不等。真的闲下来（积压 < 24）时，行为与改之前完全一致，仍然是 30 分钟一轮、每轮 3 个。

定时器是这个测试台唯一没法快进的东西，所以这条链路的**接线**用源码门禁钉住（`hosttest` 里读 `index.js` 断言闸门那行提到 `backlogPlan.drain`、批次结束后有 `if (backlogPlan.again) lastRunAt = 0;`），**策略**本身用 `planSchedule` 的 5 条用例钉住，8 个变异全部转红（`scripts/scheduler-mutate.mjs`）。

## 分级回收：让没打开过的会话自己往后退

排空解决的是「已经排上队的怎么快点跑完」，这一节解决另一半：**队列为什么会有 500 个**。真库里 524 个实时会话里，绝大多数几个月没被打开过——它们既没人看，又占着侧边栏和磁盘，而且每次提炼都要重新判断一遍。

所以设计成四档，每档只做一件可逆的事：

| 档 | 触发 | 做什么 | 可逆 |
| --- | --- | --- | --- |
| 冷标识 | 闲置 ≥ `retentionColdDays`（3 天） | 只在 `retention.json` 里记一笔 | 打开会话就回到活跃 |
| 归档 | 闲置 ≥ `retentionArchiveDays`（7 天） | 写进 `workspace.json` 的 `global.archivedSessionIds` | 取消归档即可 |
| 提炼 | 归档 ≥ `retentionDigestDays`（3 天） | 跑一次记忆提炼（复用既有管线） | 记忆本就是追加的 |
| 打包 | **已提炼**且归档 ≥ `retentionPackDays`（7 天） | `tar.gz` 收进 `<store>/packed/<id>.tar.gz`，删源目录 | `restore` 解包回原位 |

四个关键判断：

**「最后使用时间」取四个时钟里的最大值**，而不是文件 mtime：`mtimeMs`、`session_projcache.json` 里的 `lastPromptAt` 与 `createdAt`、以及台账里的 `lastPromptAt`。原因很实际——一个被打开过但没说话的会话，mtime 不会变，可它明明刚被你翻过；反过来，日志被别的东西 touch 过也不该算你用过。

**正在写的、钉住的、已清理的都不动**：`retentionQuietMinutes`（10 分钟）内的改动算「正在使用」；`pinnedSessionIds` 里的会话永远跳过——规则是用来丢弃没人读的东西，不是用来推翻读者。

**打包前必须能读回来**。`packDir()` 用 ustar + gzip 自己写（不依赖系统 `tar`，Windows 上本来也没有），写完先 `countEntries()` 数一遍条目，与写入时记录的条目数不一致就报 `ARCHIVE_UNVERIFIED` 并**不删源目录**；没提炼过的一律 `NOT_READY`。恢复时 `unpackFile()` 会拒绝绝对路径、盘符和 `..` 段，遇到就一个字节都不写（`UNSAFE_ENTRY`）。

**一次只挪 40 个**。真库首跑算出来的计划是 `cold 13 / archive 472 / digest 8 / pack 0`——472 是一次性把侧边栏改写的量。所以 `retentionMaxPerRun` 默认 40，剩下的下一轮继续；预览（默认）永远不改任何东西，只有 `apply` 才动，而且写 `workspace.json` 之前先落一份 `workspace.json.bak-retention-<ts>`。

**打包 ≠ 丢失**。归档清单里有些 id 的目录早就不在了（真库 121 条里 107 条如此），面板原本会把它们显示成「会话丢失」。所以 `listArchivedSessions()` 对已打包的会话单独给 `packed: true, recoverable: true`，与「找不到」区分开——不然用户永远分不清哪个是真的没了。

**打包省不了多少磁盘，别把它当清理工具**。真库第一个被打包的会话：目录 1,332,882 字节 → `tar.gz` 1,295,071 字节，**只省 2.8%**。原因是会话日志本身就是 zstd 帧，gzip 在已压缩数据上几乎无效。所以 `netFreedBytes` 会把自己写进去的归档也扣掉，只报净值（这一例是 38 KB），而不是拿 `freedBytes` 报个「释放了 1.3 MB」。打包真正的作用是**把会话移出工作集**（列表、每次提炼的判断、侧边栏）；要真把字节拿回来，用「清理」（`cleanupMode`）那一条——它是删掉日志只留记忆，而打包是留着日志等恢复。这两件事不该混为一谈，面板也不该把它们显示成同一句话。

分级回收有**自己的定时器**（默认 120 分钟），不复用提炼的跑批间隔：提炼受模型额度和队列长度约束，需要短间隔；而这一档只改列表和文件，两者共用一个时钟会让「让队列变小」被「队列正忙」拖住。首跑在启动 45 秒后，之后按间隔。间隔从 6 小时改成 2 小时不是「更激进」——每轮仍然是 40 个的上限，只是把收敛时间从三天压到一天。

## 会话快照：每个会话一条 git 链

这是把 `GitAutoManager` 的思路搬进来后的形态：**按会话**，不是按项目。一个会话在哪个目录工作，就给它那个目录建一条链——会话第一次被看到时如果不是仓库，就地 `git init -b main` 写一份最小 `.gitignore`；之后每次快照都接在同一条链上，折并也只折自己的提交。

**为什么不按项目分**。同一个仓库里往往同时跑着几个会话，按项目记链会让 A 会话的提交被 B 会话折进同一条链，而 trailer 里只能写一个会话 id。改成「同一分支、按会话记链」以后：快照仍然落在当前分支（不切分支、不动工作区状态），但提交的 trailer 写着 `session <id>`，`decideSquash` 发现链属于别的会话就开新提交。老的项目级记录没有 session 字段，`sessionOf()` 返回空串，因此永远不会被折进任何会话链——这是安全方向，不迁移也不会出错。

**消息的样子**（时间不再当标题）：

```
feat: 更新 Scripts、docs（+7/−1）

- Scripts: 2 个文件，+5/−1
- 主要文件: `Assets/Scripts/Ship.cs` +3/−1、`Assets/Scripts/Enemy.cs` +2/−0
分支 main · 会话 4f28e944 · 项目 First · 变更 +7/−1 行 · 3 个文件 · 其中新增 2
autosave: dsh-archived-digest · session session-4f28e944-… · 2026-11-29T14:02:30.520Z
```

标题只描述改动。模型是**可选的第二步**：`routeCandidates` 与蒸馏共用同一条路由链、同一份 `provider`/`model`，它只能替换标题（以日期开头、空、超过 72 字的改写会被拒绝），正文与 trailer 从不采信模型。

**四个安全门**，按顺序挡在提交前面：目录不是仓库且没开自动建仓 → `not-a-repo`；仓库正在 merge/rebase/cherry-pick → `operation:*`；你自己暂存了文件 → `staged-by-user`（正在提交的人不该被抢）；文件刚被写过（静默窗口 90 秒、结算窗口 120 秒）→ `settling`，下一轮**只恢复不提交**。

**冷却不是一个理由，是一次「现在别动」**。三种情况会把会话按住一段时间，并且在 journal 里写 `cooldownReason` / `cooldownUntil`，所以面板能显示「冷却中 · 编译失败 · 剩 11 分钟」，而不是让一切看起来像没反应：

| 情况 | 冷却 | 唤醒条件 |
| --- | --- | --- |
| 文件还在写（`settling`） | 2 分钟 | **看静默而不是看钟**：目录又安静满 90/120 秒就醒，构建期间一直在写就不会被抢拍 |
| 编译失败（`compile-failed`） | 15 分钟 | 只能等：钟到点再试一次，因为只有开发者能修好它 |
| 和上次快照相比没改动（`no-changes`） | 10 分钟 | **看树而不是看钟**：一有改动立刻醒，所以闲着的会话不会被每 30 秒 stat 一遍，而刚改完的文件也不用等满 10 分钟 |

冷却的三个实现要点：① 冷却只挡「时间到了本来该做的事」，不挡安全门——正在 merge、你暂存了文件，仍然是那些理由优先；② 演练（`dryRun`）既不编译也不写记录，否则一次预览就会在用户目录里跑一次构建；③ 编译门由宿主提供（`autocommitCompileGate`，`exec` + 超时 + 4 MB 缓冲），策略层只接收一个 `compile` 回调，所以冷却与编译门都有纯函数可测。

**间隔自己会长**：`nextIntervalMinutes` 用 EMA 映射改动量，10（忙）到 60（静）分钟；`t²` 曲线让中段压平，避免在两个端点之间来回跳。真仓库实测：`interval(0)=60`、`(50)=60.0`、`(120)=39.1`、`(300)=10`。

**折并只在同一条链内**（`decideSquash` 的七个拒绝理由）：没有链、HEAD 不是我们写的、HEAD 的消息里没有 marker、链太旧（12 小时）、空闲太久（90 分钟）、链已满（8 次）、累计行数超限（400 行）。折并**先 `git add -A` 再 `git commit --amend`**——只 amend 是「改了消息、把描述的那次改动留在工作区」，这个 bug 在移植时被抓到过一次，测试现在会查 `git status --porcelain` 为空且文件真在 HEAD 里。

**共用模型**意味着没有第二份 `provider`/`model` 设置：面板里只有设置页的那个「提炼模型」下拉，快照的改写请求就走它。

**面板第一眼看到的是「它在维护哪些目录」，不是开关。** 快照页顶部是一排项目卡片，一格一个工作目录：目录名、完整路径、几条链（`提交 4`）、几个活跃会话（`活跃 2`），以及最近一条快照的主题；某个会话在冷却或被延后时，卡上直接写明「冷却中 · 编译失败 · 11 分钟」。一个目录下会话多于三个时折叠成「还有 N」，点开再看——和主题卡片墙同一套折叠方式。

**静默时段也列**：卡片来自「最近活跃的会话」和「journal 里已有链的会话」的并集，但只按活跃度筛会把一个开着、今晚没干活的目录也漏掉——面板于是又变回空的。所以只要会话元数据里有工作目录，它就进墙，只是不标「活跃」、改成显示「3 天前」。

**「工作目录」有两个来源，而缓存那个会过期**：`session_projcache.json` 直接带 `identity.cwd`，读起来最省事，但它只是缓存——这台机器上它停在两个月前，于是目录全为空、卡片又是零张。`workspace.json` 的 `tables.workspaces` 是当前的：每个工作区写着 `path` 和住过哪几个会话，所以它有一票决定权；两个都没命中的会话，再用 `sessions/--C-Users-…--` 那个目录名反向对上工作区路径（`slugOf()`）。

**为什么是「目录」而不是「会话」**：原来的列表一行一个会话，同一个仓库出现好几次，而真正要回答的问题（「它在维护哪些项目」）反而看不见；更糟的是它只列 journal 里**已经提交过**的会话，于是第一次打开时整块是空的——这正是「我无从得知它在维护什么」的来由。现在卡片来自和调度器同一份候选清单（`activeSnapshots`：最近活跃、且元数据里有 `identity.cwd` 的会话），再加上 journal 里已有链的会话，两者取并集再按目录归组。

**提交落地时会弹一次提示，而且可以延后**。快照是后台发生的，所以它必须自己出声：面板每 15 秒轮询一次 journal，看到 `history[0].sha` 变了就弹一张固定右下角的卡片，写明哪个项目、哪条提交信息，并给两个按钮——「知道了」和「延后 · 30 分钟」。延后不是关掉提示：它把 `deferredUntil` 写进 journal，决策里 `deferred` 排在安全门之后、冷却之前（merge 正在进行比「等一会」更重要），到点自动恢复，下一次快照成功时把它清零。首次打开面板只记录已有历史，不会把旧提交当成新闻重播。

**节奏是设置，不是常量**：最短/最长间隔、三种冷却、延后时长、是否弹窗都在快照页可改，宿主的 `autocommitTick` 每次 tick 重读并夹取（`clampMinutes`，越界回落默认），策略层只接收一个已经夹好的 `interval`/`cooldown` 对象。

**真仓库验收**：`scripts/autocommit-test.mjs` 在临时目录里 `git init`，走完「空库不写 → 第一次快照 → 第二次折并（`status` 为空、文件进 HEAD）→ 演练不动 HEAD → 用户提交断链并把下一次推后一个间隔 → 另一个会话开自己的链 → 静默窗口挂起与恢复」，59 项；`scripts/autocommit-mutate.mjs` 的 18 个、`scripts/snapshot-mutate.mjs` 的 5 个变异全部转红（后者专门盯「延后不生效」「打开面板重播旧提交」「节奏存错键」「延后按钮不延后」「路由缺分支」）。

## 实时会话：为什么「刚聊完的」原来不在范围内

这是个容易被忽略的边界：**没有归档的会话，本插件看不到。** 归档动作由你触发，所以一段刚结束的对话要等你归档它才可能进记忆——而大多数人从不归档，于是记忆一直是空的。本机实测：某天写了 11 个会话，其中归档数为 **0**；全机 502 个会话里只有 77 个是归档的。

打开「提炼实时会话」后，本插件会把**已静默**的未归档会话也当作提炼对象。

**不需要任何会话钩子。** 这一点是实测出来的，不是猜的：正在进行的会话，它在磁盘上的日志已经完整且同步——从一段**运行中**的会话解出了 23609 个事件，包括它的最后一句话（见 `scripts/livee2e.mjs`）。日志按 flush 追加，所以「日志不再变化」就等于「这段对话结束了」，不需要向宿主询问任何东西。

**静默窗口（默认 90 秒）。** 正在写的会话不会被提炼，否则只会记住半截对话；下次跑批再收它。窗口比任何一次模型调用加长工具执行的时间都长。

**成本是有意的上限。** 未归档会话很多（本机 426 个 / 245 MB，其中 422 个已静默），所以实时通道单独限流（默认每轮 2 个），不会把归档那部分的任务挤掉。这也是它默认关闭的原因。

**安全不变式：清理永远只作用于归档会话。** `cleanup` 的 id 映射只从归档清单构建，所以实时会话不可能被删——实时通道只写记忆，从不回收磁盘。`scripts/livetest.mjs` 把这条钉住了。

**「没有可记的」不是失败。** 一行字的会话被记为 `state.skipped` 而不是 `state.failed`，否则几百个短会话会把真正的失败埋掉；同时它也不会每轮都被重新解码。

## 进行中的会话：只读增量提炼

上一节的实时通道有一个说不出口的缺陷：它等会话**静默**才动手，于是你今天正在聊的这一段永远不会进记忆——而聊得越久的那一段，恰恰是最该被记住的。

增量通道解决这个，并且遵守一条硬约束：**会话日志一个字节都不改。**

**怎么做到的。** 每个事件的 JSON 里带一个单调递增的 `seq`（实测本会话 8350 个事件里 8349 个有 `seq`，且严格递增；唯一没有的是文件首行的 `session` 头事件，它自己就是第 0 条）。所以「提炼到哪了」可以表达成一个整数水位线，存在插件自己的 `<store>/live-cursors.json` 里——**永远不写进会话日志**。下一轮只读 `seq > lastSeq` 的事件。

**怎么证明它是只读的。** 不能靠「sha256 没变」——进行中的会话本来就在被 agent 追加写，整文件哈希每一轮都在变。判据必须是**前缀不变**：记录上次的大小与前缀哈希，之后只比对 `buf.subarray(0, beforeSize)`。`scripts/appendcheck.mjs` 做的就是这个，实测输出 `+0 bytes appended / prefix IDENTICAL / RESULT: append-only`。

**怎么标注已提炼部分。** 三层，都落在插件自己的存储里，不碰会话：

1. 水位线 `lastSeq` —— 面板「进行中」每行显示它，以及「已是最新」/「有新内容 X MB」。
2. 游标还记 `segments` 与 `bytesAtDigest`，所以一段会话被反复提炼多次是可数的。
3. 记忆条目带 `partial: true`，渲染时也标明这是**部分**提炼。

**回退保护。** 会话日志被截短（`detectRewind`）时水位线重置到 0，而不是永远跳过。否则一次日志损坏会让你此后再也读不到这段会话。

**部分提炼的会话不能被清理。** 只提炼到 `seq=9646` 的会话，它的完整内容还没进记忆；`cleanupSession` 因此加了一道 `PARTIAL_DIGEST` 门禁，拒绝删这种会话的日志。同时 `needsDigest` 让 partial 会话仍然可以接受一次**完整**提炼——否则它会卡在「既不能清理、也不会再提炼」的死角里。

## 整理：记忆自己也会变脏

提炼会不断往里加东西，时间一长记忆自己就成了新的噪声源。整理就是回头收拾它。面板上只有一个「一键整理」按钮（记忆中心页），执行前会二次确认——因为这一步会重建主题、合并技能、按保留期清理已失效事实，不会静默发生。

**为什么技能目录是最大的成本。** 技能会被宿主注入每一轮对话，所以它是**永久**开销，而且单调增长。本机实测：142 个技能、12841 字符、**约 3669 token 每一轮**。这比 facts 台账的噪声严重得多，所以整理把它排第一位。

**三类动作，风险递增：**

| 动作 | 做什么 | 默认 |
| --- | --- | --- |
| 重复事实合并 | 文本高度相似的同 kind 事实，保留强的、把弱的标 `validUntil` + `supersededBy` | 整理时执行 |
| 失效事实清理 | 强度低于地板的 `open` 类事实标为失效 | 整理时执行 |
| 重复技能合并 | **按「教训」而非名字**判定同义技能并合成一个（见下节） | **默认执行**；落选者归档到 `skill-trash/` 而非删除 |
| 元技能撤下 | 只讲「委派协议本身」的复述类技能（mnemon 工具没绑定 → 报 skipped）整条撤下 | **默认执行**；加载过的一律不撤，撤下的归档到 `skill-trash/` |

### 技能近义归并：按「教训」判同，不按名字

技能目录是唯一**每轮都在付费**的资产：每个技能的名字 + 描述都会被注入每一轮对话，不管你这次用不用得上。本机实测 149 个技能 ≈ 3,600 token／轮。而它的增长方式决定了必须有归并：**146 个技能各自只来自一个会话**——每聊完一件有用的事就产出一个，从没有东西把重复的折回去。

老检测器比的是 `slug + description + title`。那是个错的信号，而且本机数据直接证明了这一点：`resume-dsh-handover-session` 和 `resume-dsh-session-handoff` 教的是同一套交接流程（读交接包原文 → 跑门禁统计 PASS/FAIL/SKIP → 查 git status/diff 区分「已修复」与「已提交」→ 编译验证 → 产出计划等确认），但两者的标题被模型分别改写，**head 分数只有 0.072**，永远归并不掉。反过来，两条讲不同事情、只是用词相撞的技能却能拿高分。

所以现在的判据看**它教了什么**（`lib/skill-match.js`）：

| 信号 | 内容 | 作用 |
| --- | --- | --- |
| body | description + whenToUse + steps + pitfalls + verification | 主判据；description 是那句话的问题陈述，正是重复项会复述的东西 |
| coverage | 双方 steps 互相解释的程度，**取两个方向的较小值** | 区分「换个说法的同一套流程」与「窄技能只是宽技能的特例」——单向覆盖率会把后者误判成前者 |

阈值用真实目录标定，不是拍的。**旧值 0.62 是一条从未生效的线**：在 526 条真实技能上跑完全部 138,075 个配对，全库最高的一对「最近邻」相似度只有 **0.612**（`mnemon-delegated-review-tool-fallback` ↔ `mnemon-review-channel-unavailable-triage`），`>= 0.62` 的条目是 **0 个**——也就是说「自动归并」上线以来一次都没触发过，而且在这套库里永远不可能触发。按分布重新标定后是 **报告 0.45（127 对）、自动归并 0.55（16 对 / 7 个簇 / 21 条，最大簇 8 条）**。不对称是故意的——假合并会静默毁掉一条独立教训，假不合并只是多一个目录条目，所以自动归并的线必须高于报告线；0.55 之下 21 条属于 7 个真重复簇（最大那个 8 条全是「被委派做 mnemon 复核但工具没绑定」的同一件事），0.45–0.55 之间的 111 对留给人工确认。

**写的时候就折，而不是事后补。** `writeSkill` 新建技能前先问 `bestHomeFor`：如果已有技能教的是同一件事，新技能**写进那个已有条目**（步骤/坑/验证合并、sources 追加那个会话），不新增条目。事后归并要靠有人想起来点一次「一键整理」，而写时归并是自动的。`foldInto: false` 可以显式退出。它只会归到**已经存在**的 slug，所以不可能凭空造出或删掉技能。

**合并只归档，不删除。** 技能的移除走 `skill-trash/<slug>-<时间戳>/`，目录里是完整的 SKILL.md。这一点是自动合并能成立的前提：事实台账一直是「取代而非删除」，技能却不是——合并原本会直接 `rm` 掉目录，一次错判就永久毁掉一条教训。现在目录同样变小（目录大小才是每轮付费的东西），但落选的那份还能捞回来，盘上也看得见。只有显式 purge 才会跳过归档。

**合并按簇执行，不按对。** 簇 A≈B≈C 里，按对合并会把 C 的步骤写进 B、随后又把 B 删掉，C 的内容就丢了。现在每簇只写一次，把全簇的 steps / pitfalls / verification / **sources** 都并进存活者——最后这一项有单独的回归断言：`writeSkill` 的去重只认 `sessionId`，不显式传 losers 的 sources 就会丢掉，存活者会看起来「只来自一个会话」，从而在之后的排序与合并里被低估。

### 撤下协议复述：只撤「同一件事的第 N 个说法」，不撤工程教训

技能库里最难看的一类冗余不是内容重复，而是**同一件事被反复复述**：本机有 25 条技能都在讲同一句「被委派做 mnemon 复核，但 mnemon 工具没绑定，于是报 skipped 而不是伪造写入」，名字分别是 `delegated-review-without-tool-bindings`、`mnemon-delegated-review-missing-tools`、`escape-gated-delegated-review`、`diagnose-missing-tools-in-run-code-subagent`……归并只能把它们并成一条，而这条**教的东西本身不值得占一个目录条目**：它描述的是协议边界，不是可复用做法。

**口径是窄的，这是刻意的。** 最初按「名字里含 `dsh` / `plugin` / `delegated` / `mnemon` / `tool-binding`」筛出 54 条（10.4%），逐条看下来发现其中 26 条是**DSH 插件工程技能**（`dsh-plugin-click-404-debug`、`dsh-client-plugin-sidebar-panel`、`dsh-plugin-upgrade-with-runtime-pnpm`、`dsh-startup-plugin-load-triage`、`dsh-sandbox-git-commit-escalation`…）——那恰恰是日常最常用的工作，撤掉等于删掉最有复用价值的教训。所以最终只撤 **delegation / mnemon / unbound-mcp / tool-binding** 这一族，且 **`loads > 0` 直接豁免**：规则用来丢弃没人读的东西，不是用来推翻读者。

**只匹配名字与标题，不匹配 description。** `textOf` 只拼 `slug + title`。第一版把 description 也拼进去，于是 `dsh-plugin-click-404-debug` 因为描述里提到「mnemon 桥是好的」而被误撤——描述里合法地提到某个词，并不意味着它属于那个族。

**先撤后并，顺序有含义。** 先 `removeSkill` 归档，再对剩下的技能做归并。反过来的话，簇会把将死技能的步骤折进幸存者，让「协议故事」活在另一个名字里——你撤掉了一条，却在别处得到它的简化版。有断言钉住：将死技能不会出现在任何簇的成员里。

**归并阈值 0.40，但加了中位数与程序地板。** 阈值本身是量出来的：真库 516 条在 0.40 上有 124 对相似；`0.35 / 0.40 / 0.45 / 0.50` 分别得到 343 / 124 / 52 / 17 对。直接按 0.40 合并是错的——**124 对里「`stepCoverage ≥ 0.5` 或 `score ≥ 0.55` 的只有 1 对**，也就是说这个区间绝大多数是**用词相近的不同教训**（`github-repo-security-audit-via-sparse-clone` ↔ `verify-issue-fixed-on-current-main` 共享 git remote 词汇，程序完全不同）。所以两处收紧（`lib/skill-curate.js`）：

- **幸存者取中位数（medoid）**，不是「细节最多」也不是字母序。并查集的传递聚类会链式搭桥：A≈B、B≈C 就得到 {A,B,C}，而 A 与 C 可能毫无关系。对簇内其余成员相似度之和最大的那个才是簇的中心。
- **成员必须与 medoid 直接相似 ≥ 阈值，且（`stepCoverage ≥ PROCEDURE_FLOOR` 或 `score ≥ STRONG_SCORE`）**——complete linkage，切断链式搭桥。地板 `0.35` 是 p10 标定的：全库 `stepCoverage` 的上限只有 **0.507**，124 对的分位是 `0.507 / 0.358 / 0.269 / 0.197 / 0.159 / 0.127`，所以设 0.5 等于又造一条永不触发的线（和上一节 0.62 同一个错）。

**撤下要趁早：根本不写，比写完再撤便宜。** 上述规则是「整理时撤下」，可实测发现光这样不够——把 25 个委派审查类会话放回队列之后，提炼又照着它们造出了 `mnemon-delegated-review-with-unbound-tools`、`delegated-review-missing-tool-binding-fail-closed` 这类同义技能，等下一次整理才被撤掉，中间它们既占镜像目录又进每轮提示词。所以在**写入时**就过一道 `shouldPublish()`：名字命中协议族的技能不落盘。判据看**名字**不看标题与描述——「插件点击 404，但 mnemon 桥是好的」是一条真实工程教训，它的标题里藏着 `mnemon`，按标题过滤会误杀。这也是「先在真库上跑一遍再确定口径」的又一次验证。

**真库效果**：516 → **488** 条，撤下 19 条协议复述、折并 9 条（8 个簇，最大簇 3 条），镜像目录同步降到 119 条。`scripts/curatetest.mjs`（13 项）+ `scripts/curate-mutate.mjs`（9 个变异）钉住全部判据，包括「仅共享词汇、无程序重叠 → 不合并」与「折叠必须把被并方的独特 pitfall 带过来」。

### 蒸馏时先看目录：不要再造一个近义词

只靠事后归并治不住重复，因为**提炼那一刻的模型根本不知道目录里已经有什么**：`lib/distill.js` 的 prompt 里只有本次会话，模型每次都在 500 多条已有技能之外重新发明一个名字。于是同一件教训被拆成 `delegated-review-without-tool-bindings`、`mnemon-delegated-review-with-missing-tools`、`delegated-memory-review-without-tool-bindings` 等 10 条。

现在 `catalogueContext()` 会用本次会话文本对全部技能的 description 打分，取最相近的 36 条（≤2,200 字符）作为「已有目录」段插进 prompt，并明说规则：*如果下面某条已经是同一件教训，就**逐字复用**那个名字*。这是把去重从「事后合并」前移到「生成时就不重复」——后者便宜得多，而且不会误伤。

### 目录配额：只有「每轮可见」的才是付费的

技能目录每轮都在付费：本机 526 条技能的「名字 + 描述」合计 **53,778 字符 ≈ 24,445 token／轮**，而其中 **92.8%（480 条）从未被加载过一次**。这 526 个目录还全部发布在 `$DSH_HOME/skills`（每个都带 `<!-- dsh-archived-digest:mirror -->` 标记），把全局技能目录整个占满了。

所以加了一层**配额**：`mirrorQuota` 只在**镜像**里做减法，本地库一行都不动。

- 保留判据：**被加载过**（`skill-usage.json` 里有 `loads > 0`）、**最近 `mirrorRecentDays`（默认 30）天产出的**、或者被显式 pin 住的；其余从 `$DSH_HOME/skills` 撤下。
- 超出 `mirrorMaxVisible`（默认 120）时按 `loads` 降序 → 最近加载时间 → 产出时间 → slug 排序截断；**pin 住的条目先占位**，不会被 cap 切掉（这一条有回归断言，最初的实现就是纯 `slice(0, max)`，把调用方明确要保护的条目切掉了）。
- 撤下 = `unmirrorSkill`，只删镜像那份、并在索引里记 `mirror: null` + `unmirroredAt`；**本地库的 `SKILL.md` 原样保留**，所以仍可检索、仍能用 `remirrorSkill` 一键放回。手工技能（不带标记的）永不触碰。
- 面板技能页多一个「每轮可见 N / M」的读数，条目上撤下的那条显示「已从目录撤下（可恢复）」而不是「发布失败」——这两件事在界面上必须分得开。
- 执行时机：`compact()` 的第 4 步自动跑（默认 `mirrorQuota: true`），面板「整理目录」按钮走 `/skills/quota`。**默认 dry-run**：`apply` 必须显式传 `true`，所以面板上一个漏传参数的 bug 不会悄悄缩表。
- 计数从哪来：`tools/post-execute` 钩子记 `skill` 工具的加载。钩子上线之前的历史加载**可以回填**——`scripts/backfill-usage.mjs` 扫全部会话日志的 `tool/call` 事件，实测 491 个会话里 118 次技能加载、命中 38 条（共 514 条）。不回填的话，所有老技能都会被当成「从未用过」，第一次跑配额就会把它们全撤下。

**为什么用并查集聚类而不是逐对合并。** 三个互相相似的技能 A≈B≈C，逐对合并的结果取决于排序：先合 B→A 会让 C 指向一个已经不存在的技能；先合 C→B 会让 A 落单而 B 消失。两种都是错的，而且引入输入顺序依赖。并查集一次成簇，簇内按「细节数 → sources 数 → slug」选存活者，结果与输入顺序无关（有断言钉住）。

**永远不会 delete。** 除了用户手动「忘记」，整理对事实只做 supersede——保留 `validUntil`、`supersededBy`、`supersededReason`，所以随时能看见「这条为什么被取代」。

**阈值为什么是 0.75 而不是写入期的 0.5。** 在真实 1755 条事实上标定过：0.5–0.6 是「同话题不同事实」的假阳性带（例如 0.510 的「把代码注释里的历史断言与 git 提交版本对质」vs「会话未提供 git 是否可用的信息」——这显然是两件事）。0.9 以上才是真复述。写入期用 0.5 是因为那条路径有人看着、且合并是可逆的；无人值守的 housekeeping 不能拿 0.5 赌，静默毁掉两条不同事实不可接受。实测在 0.75 下 100 个候选对收敛到 **8 组真重复**。

**整理本身也会算完整代价。** 一次整理仍然要比较 153 万个事实对（本机实测 `pairsCompared: 1539135`）——所以它是按钮，不是每秒轮询的东西。

---
## Agent 工具

注册了**两个**工具：一个只读、一个管理。

```
memory_recall
  query: ...            # 必填
  limit / kind / deep   # 事实条数 / 只要某一类（decision、pitfall…）/ 是否扫描归档原文
  mode: transcript      # 读回某个归档会话；sessionId 指定会话，full: true 取整份原文（默认只给命中窗口）
```

```
working_memory
action: status       # 库存与进度（默认精简；detail: true 才给全部已提炼 id 与失败详情）
action: sessions     # 列出归档会话
action: digest       # 提炼（可带 sessionIds）
action: cleanup      # 清理已提炼的会话
action: memories     # 逐会话记忆列表
action: skills       # 技能列表
# 记忆层
action: topics       # 聚合出的主题
action: facts        # 事实台账（含失效历史）
action: remember     # 手动加一条事实，走同一套合并管线
action: compact      # 一键整理：重算主题、合并技能、按保留期退休失效事实
# 进行中会话
action: live         # 未归档的实时会话（含水位线）
action: live-digest  # 对进行中会话做只读增量提炼
# 治理层
action: rules        # 规则中心：list / add / approve / withdraw / conflicts / resolve / context
                     # 细节放在嵌套的 rule 对象里：rule: { action, text, type, strength, scope, reason, condition, id, key, resolution, maxChars }
action: organize     # 同 compact（面板「一键整理」走这条路）
action: archive-idle # 归档久未打开的会话原文（不删任何东西）
action: archive      # 归档指定会话原文
action: retention    # 分级回收：默认只返回计划（apply: true 才挪动；sessionIds 非空则改为恢复已打包的会话）
action: autocommit   # 会话快照：默认只回报（apply: true 才提交；session 指定一个会话）
# 本地仓库
                     # 安全门不受 apply 影响：用户已暂存内容、正在 merge/rebase、非白名单分支一律让位
```

**为什么这次拆开就成立了？** 上面「工具签名也要省」那节记过一次失败：拆成两个工具反而更贵，因为工具按注册计费。那次拆失败的原因是拆错了方向——两个工具**都在做管理**，一次调用还是要在 19 个 action 里挑。这次拆的是**调用频率**：读（`memory_recall`，4 个参数，是模型真正会在任务中途自发调用的那个）与管理（`working_memory`，写和维护）。新工具必须同时在 profile 的 `toolTrim.allow` 里登记，否则会被 token-optimizer 直接裁掉——这一步漏了，工具注册成功但模型看不见。

### 常驻规范：让「开头说的规矩」活过压缩

自动召回是按**相似度**取东西。它解决不了一类问题：用户在做之前就把规矩说了——「别用 sed 改文件」「提交前先跑门禁」「面板里的字必须是中文」——然后过了两小时、压缩了三次，模型在新的一轮里对着满屏代码却忘了这些。

这不是猜测。一份公开的长对话实测（20 轮，含多次压缩）给出的数字是：**没有任何记忆时，压缩后规范遵守率从 75% 掉到 15–28%；把规范逐字重注入能维持在 42–50%**。同一份记录里，全量注入 36,552 token，按相关性选 3,957 token，省 89%。两条结论直接决定了这里的做法：**必须有常驻层**，而且**必须是逐字原文，不能是再摘要一遍**。

四个动作，缺一个都不成立：

1. **提炼时自动产出约束**。蒸馏的 JSON 多一个 `constraints` 数组（`action` / `strength` / `evidence`），证据要求抄用户原话；规则段明确写着「只记 USER 说的工作方式要求，`[]` 是常态，绝不把自己的建议升级成规则」。落库走治理层（`authority: user_stated`、`reviewMode: auto`），所以它在面板里、在规则中心里、和手动写的规则是同一类东西——**约束进规则台账，不进事实台账**：事实描述世界，规则描述做法，混在一起就再也说不清「这条该不该每轮都出现」。
2. **每轮常驻注入，不等相似度**。`agent/pre-step` 现在先放 `## 常驻规范（archived-digest）` 段，再放按相似度召回的块。硬约束在前、软约束按权威链排序，逐行累加字符直到 `standingMaxChars`（默认 700）；超出的行不是静默丢掉，而是写「还有 N 条未列出」。**原来的注入条件是「四个层里至少命中一条」，于是「继续」这两个字永远拿不到规范**——这条门槛已经删掉，现在只要台账里有约束就注入。
3. **压缩之后逐字重锚**。监听 `session/event` 的 `compaction/end`，把会话 id 记进一个 10 分钟 TTL 的 `Map`；下一轮的常驻段标题换成 `## 压缩前你要求的规范（原文）`，内容仍是原文，用完即删——只重锚一次，不刷屏。这里刻意不做「把规范再摘要一遍」：摘要是模型对模型说的话，两层之后就只剩语气了。
4. **可度量**。`node scripts/standing-test.mjs` 里除了 22 条行为断言，还固定了「块里的规则与台账逐字一致」「重锚只发生一次」「standing 排在相似度召回之前」这三条不变量；`scripts/standing-mutate.mjs` 用 14 个反向变异证明它们真的会咬人。

**这一层现在测出来是什么样**（`node scripts/standing-metrics.mjs`，真库 20 个最近会话）：台账是空的（0 条规则），常驻块 0 字符，最近 307 条用户消息里 74 条带祈使语气（24%，上界，混着任务请求），其中**自称长期有效的只有 3 条（1%）**，而这 3 条一条都没进台账。这不是实现坏了——是提炼还没跑过一轮：`rules.json` 在新代码上线前根本不存在。这个空台账就是 D 那一步的意义：**下一次再讨论「规范有没有守住」时，不用凭感觉，跑一条命令。**

度量脚本刻意给两个数：上界（带祈使语气，混任务请求）和下界（自称「每次/一律/始终」，且短到像一句指令）。只报上界会把自己的判断吹成 24%，只报下界会漏掉「你先别改，先分析」这类没说「每次」但确实是规矩的话。两个都印出来，读的人自己决定信哪个。

一个必须交代的边界：常驻段只值 700 字符。写得越多，每轮都在付钱，而且真正重要的那条会被稀释。所以它默认只收「用户亲口说过的、关于工作方式的要求」，模型自己总结的经验仍然走相似度召回。

### 自动召回：把记忆推给模型，而不是等它来拿

这是本轮最重要的一条，因为它是被**用数据**逼出来的。全库 524 个会话、74,779 次工具调用里，`working_memory` 只出现 **34 次（0.045%）**，分布在 8 个会话；其中 **19 次是我自己开发期的探针**，真实业务写入只有 9 次，**真实工作里的检索只有 1 次**（2026-11-25 的一次建模复盘）。同期 `mnemon_*` 13 次、`hindsight_*` 4 次——不是这个插件特别不受欢迎，而是**没有任何一个记忆工具会被主动打开**。

根因写在工具描述里：原来的 description 结尾是 *"Use when the user asks about history/archived sessions, wants old conversations remembered or searched…"*——只在「用户主动问历史」时才用。模型严格遵守了这句话，所以任务中途永远不触发。

现在 `agent/pre-step` 钩子每轮做一次检索（`lib/auto-recall.js`），命中了就**追加**一条带自己 `source.kind` 的用户消息：

- 只在 `step === 1`、`decision.kind === 'enter'`、未 abort 时跑，且只取**最后一条真实用户消息**当查询（拼全史会让早已放弃的话题压过当前问题）。
- 有最小长度门槛、拒绝纯斜杠命令与纯标点；**4 个层都空就不注入**——`recall()` 的 `block` 在无规则时也会返回一个 `## 规则约束` 标题，所以「block 非空」根本不能当作「有东西」。
- 不传 `excerptLimit`、显式 `deepSweep: false`：每轮都扫一遍全部归档是 2M 字符的账单。
- 预算 1,400 字符，超出按**行边界**截断并明写「已截断」——静默截在半句上是让模型把半句当结论。
- 块里的条目是**单行**的：主题正文截到 240 字符、会话摘要 220、原文摘录 600，截断用 `…` 标出来。实测一条会话摘要有 600–900 字符，两条就能吃光整个预算，而每一条都只讲一件事。
- 没有规则时不输出 `## 规则约束` 这个空标题。`recall()` 在无规则时也会返回它，所以「块非空」从来不是「有东西可注入」的证据。
- 块里明写「这是历史结论，不是本轮对话；与现场冲突时以现场为准」，末尾指路 `memory_recall`。
- 注入的消息带 `source.kind = plugin:dsh-archived-digest:auto-recall`，所以下一轮的钩子能认出「这是我自己写的」，不会把自己的块当成新问题再查一遍。
- 系统提示里另加一段 5 行说明（`category` 由 `ctx.inject(['systemPrompt'])` 注入），告诉模型「每轮会推历史结论给你、要更深就去 `memory_recall`」。
- 全部开关在设置里：`autoRecall` / `autoRecallMinChars` / `autoRecallMaxChars` / `autoRecallTopics` / `autoRecallFacts` / `autoRecallMemories`，默认开。

会话预览已经移除。它原本用于「提炼前先看看这个会话值不值得提炼」，但真机 54 个可提炼会话里有 4 个根本没有可展示的用户/助手文字，预览对它们只能显示一句错误；而它换来的却是一整条后端解码链路、一套分段协议和 9 条断言。需要判断会话价值时，看会话行上的状态徽章与字节数就够了。

`remember` 也走同一个合并管线，所以你补一条和已有结论同义的事实会更新它，而不是并存。

### 工具签名也要省：按「注册」计费，不按「调用」

工具定义是每一轮都在 prompt 里的固定开销，和技能目录一样是税。实测这个工具原本 6440 字符 ≈ **1840 tok/轮**，其中 27 个参数的 schema 就占 5591 字符，而其中 9 个（`rulesAction`/`type`/`strength`/`scope`/`reason`/`condition`/`id`/`key`/`resolution`）只服务于 `rules` 一个 action。

第一版拆成两个工具（`working_memory` + `memory_rules`），**实测是回退**：两个都注册时 2072 tok，比原来还贵 232——因为工具按「注册」计费，拆开只是多付一份外壳。改成把 9 个字段收进一个嵌套的 `rule` 对象属性：5339 字符 ≈ **1525 tok / 19 个参数**，每轮省约 315 tok。嵌套对象还能挂自己的描述，所以「`text` 是规则正文而不是操作名」这类说明没有丢。

### 去噪：注入文本不算对话

Harness 会把「运行时快照」「技能目录」「审批策略变更」「自主目标轮次」这些东西以 `user/message` 的形式重放进日志。它们长度可观（一个目标轮次 600+ 字符，一个压缩摘要块 32K–85K 字符）却零任务内容，如果不剥掉，每次提炼都在为它们付钱，而事实台账里会出现一句「用户说过」其实谁也没说过的话。

`lib/session-log.js` 分三层剥：带标签的整块（`<system-reminder>`、`<available_skills>`、`<environment_context>`、`<goal_round>`）、不带标签的整行（运行时上下文、时间戳、时区说明）、以及**混在行内的同一批句子**——压缩摘要会把它们当条目重放（`- 【3】Time sampled while preparing …`），所以行首锚点抓不到，必须按句子子串切。剥完只留下空壳的条目（`- 【3】`）一并丢掉。

`[Compressed conversation section]` 单独处理：它是压缩代理对**同一会话更早轮次**的摘要，而那些轮次本身还在日志里（实测 349/349 个 `mNNNNN` 引用都能在同一文件里解析到）。所以它只在「前面已经有真实轮次」时跳过——纯粹是重复，不跳过等于让模型总结一份总结；如果某个会话**以**它开头，那就没有可重复的东西，照原样保留。

实测（54 个 present 会话）：剥前 129 处注入文本存活，剥后 3 处，且这 3 处都是助手自己在讨论压缩机制时写下的句子，属于真实对话，不该被删。


## 治理层：权威链、规则、冲突

事实台账回答「我知道什么」，治理层回答「谁的结论优先，以及哪些话是硬的」。

**权威链**（`lib/authority.js`）：每条事实都带一个来源等级，冲突时按它排序而不是按新旧或强度——同样的问题每次都得到同样的答案：

```
current_instruction (6) > task_constraint (5) > project_rule (4)
      > domain_rule (3) > personal_preference (2)
      > model_suggestion (1) > imported_unconfirmed (0)
```

等级从显式 `authority` 取，否则从 `confirmation` / `source` / `kind` 推导；**说不出出处的按 `model_suggestion` 算**，所以一条没标注的事实永远不会盖过用户确认过的结论。

**规则中心**（`lib/rules.js` + `lib/rules-store.js`）：条件是**受限 JSON 树**，不是自由文本也不是 SQL。算子被白名单限定在 `and/or/not/eq/ne/gt/gte/lt/lte/in/exists`，每个叶子路径必须在 `CONDITION_FIELDS`（`kind/topic/scope/object/source/state/priority`）里，取值走 `hasOwnProperty` 所以碰不到原型链。没有 `eval`，没有查询拼接。

三条硬性质：

| 性质 | 做法 | 为什么 |
| --- | --- | --- |
| 裁决不删数据 | 冲突裁决只写 `adjudications`，规则本体与版本保留；`withdraw` 是 `status` 变更 + `validUntil` | 一次判断失误不该让一条规则永久消失 |
| 硬约束不被预算裁掉 | `must`/`must_not` 超出预算时返回 `hard_constraints_exceed_budget` 并报 `required`/`overflow`，**不静默丢弃** | 悄悄丢掉一条「禁止」比报错危险得多 |
| 生效 ≠ 授权 | 规则只影响上下文，不触发任何动作 | 一条被提炼出来的偏好不该变成执行许可 |

审核三档 `auto / semi / manual`，默认 `semi`：硬约束与高影响范围进候选等人工确认，软偏好直接生效——放走一条建议很便宜，让一条没确认的约束去指挥提示词不便宜。

面板设置页的「规则」折叠区把未裁决冲突排在最前，四个按钮（采用 A / 采用 B / 都保留 / 都暂停）都只记录裁决，并明确写着「裁决不删除规则」。

## 和记忆插件的关系

本机装过三个记忆插件。本插件**不向任何后端写数据**：本地台账是唯一真相源，导出层已经移除（原来那套「检测到 OpenViking / Mnemon 就推过去」的逻辑，本机从头到尾没成功推送过一次——`state.exports` 从未产生记录，`lib/backends.js` 也已删除）。所以这里只留一份状态说明，帮助你知道本机还有哪些记忆实现：

| 插件 | 本机状态 | 说明 |
| --- | --- | --- |
| `@openviking/dsh-memory-plugin` | profile 里已 `disabled: true` | 原来只做检测，且它没有文档写入 API（只有会话捕获） |
| `dsh-mnemon` | 已安装但**未启用**（不在 bundles 里） | 未对接 |
| `memory-eternal` | 已安装但**未启用** | 未对接 |

## 安装

```bash
# 从 GitHub 装（推荐）
dsh plugin add github:LLL-lyh0/dsh-archived-digest

# 或者先 clone 再按本地路径装
git clone https://github.com/LLL-lyh0/dsh-archived-digest
dsh plugin add link:./dsh-archived-digest
```

装完**重启宿主**才生效（bundles 只在启动时读一次）。

本插件依赖宿主自带的 `@deepseek-ai/dsh-llm`（LLM 后端），以 `peerDependencies` 声明、`optional: true`。它是懒加载的：加载不到时插件不会挂掉，而是退化成"只做本地提炼、不调模型"。

### 从源码开发

把插件目录链进 profile 的 `node_modules`，改源码即刻生效。**必须是链接，不能是拷贝**——用 `cp -r` 或某些 `ln -s` 在 Windows 上会得到一份拷贝，之后改源码不再生效，而且不报任何错：

```bash
cmd //c "mklink /J dsh-archived-digest D:\path\to\dsh-archived-digest"
stat -c '%i' node_modules/dsh-archived-digest/index.js /d/path/to/dsh-archived-digest/index.js
# 两个 inode 必须相同
```

探针确认插件真的加载了：

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:58902/api/dsh-archived-digest/status
# 200 = 已加载；401 = 没加载（宿主网关直接拒了）
```

## 测试

```bash
node scripts/selftest.mjs      # 解码 / 提炼 / 清理 / JSON 修复 / 截断收缩 / 去噪，23 项
node scripts/hosttest.mjs      # 假 ctx 挂载整个 Host（含两个工具、自动召回钩子、治理层、整理开关、技能折入、目录配额路由与加载计数、status 精简与 detail、排空批次策略、模型目录与路由顺序、分级回收预览与净释放口径、会话快照的开关/定时器/编译门默认值/延后路由/按目录归组的项目墙、常驻规范的默认值与压缩钩子），134 项
node scripts/clienttest.mjs    # 迷你 React 渲染面板（含 7 个 tab）+ 主题卡片墙的折叠 + 目录配额读数 + 模型下拉 + 分级回收卡 + 快照 tab（项目卡片墙与折叠、冷却说明、编译门、落地弹窗与延后按钮、节奏输入），140 项
node scripts/memorytest.mjs    # 事实合并 / 时效 / 主题 / 检索 / 单一相关性下限 / 台账缓存，33 项
node scripts/tiers-test.mjs    # 四层召回 / 原文扫描 / 一键整理 / 归档闲置，18 项
node scripts/livetest.mjs      # 实时会话范围 / 静默窗口 / 清理不变式，21 项
node scripts/incrementaltest.mjs # 水位线 / 增量取数 / 回退 / 部分提炼门禁 / 阈值，28 项
node scripts/assemblertest.mjs # 流式分片归类 / 降级 shim / 预算升级，27 项
node scripts/copytest.mjs      # 面板语言：中文界面必须是中文，16 项
node scripts/rulestest.mjs     # 权威链 / 受限期条件 / 冲突裁决 / 硬约束预算，56 项
node scripts/skillmatchtest.mjs # 技能近义判定 / 并查集聚类 / 写时折入 / 归档不删除，23 项
node scripts/skillcompat.mjs  # SKILL.md 对技能中心可解析，23 项
node scripts/mirrortest.mjs   # 技能发布与不覆盖用户技能，14 项
node scripts/skillusage.mjs   # 目录配额：保留判据 / cap 排序 / pin / 撤下与恢复 / 不碰手工技能，13 项
node scripts/distilltest.mjs  # 蒸馏 prompt 的「已有目录」段落 / 路由身份透传 / 链路顺序 / 截断识别，15 项
node scripts/curatetest.mjs   # 元技能撤下 / 中位数幸存者 / 程序地板 / 先撤后并 / 归档 / 发布过滤，15 项
node scripts/retrytest.mjs    # 失败分类 / 退避 / 余额与限流分开 / 截断不退休 / 5xx 不退休 / runs 与 attempts 分离，17 项
node scripts/routehealthtest.mjs # 路由健康：排序 / 余额暂停 / 429 短暂停 / 5xx 两分钟 / 成功清除 / 不丢路由，10 项
node scripts/retention-test.mjs  # 分级回收：四个时钟取最新 / 冷与归档 / 钉住豁免 / 静默窗口 / 提炼后打包 / 打包前回读校验 / tar 往返与路径穿越 / workspace 备份，27 项
node scripts/standing-test.mjs   # 常驻规范：硬约束排前 / 预算与 dropped / 不发明规则 / 相似度合并与升级 / 压缩后逐字重锚一次 / 开关生效 / 字符串形态的约束 / 会话键一致 / 规则不被注入两次，22 项
node scripts/standing-mutate.mjs # 常驻规范的 14 个反向验证（含「重锚不换标题」「开关被忽略」「预算不生效」「字符串约束被丢弃」「会话键不一致」「规则付两次钱」）
node scripts/standing-metrics.mjs # 常驻规范的可复跑度量：台账构成 / 预算占用与每轮 token / 去重阈值敏感度 / 提炼覆盖率（上下界）
node scripts/autorecall-mutate.mjs # 自动召回的 15 个反向验证（每个变异必须让对应用例变红）
node scripts/distill-mutate.mjs    # 目录提示的 7 个反向验证
node scripts/skillusage-mutate.mjs # 目录配额的 11 个反向验证
node scripts/usagecount-mutate.mjs # 加载计数的 2 个反向验证（工具名带命名空间、面板读用量）
node scripts/curate-mutate.mjs     # 元技能撤下与发布过滤的 11 个反向验证
node scripts/retry-mutate.mjs      # 重试策略的 12 个反向验证
node scripts/routing-mutate.mjs     # 路由身份 / 健康记录 / 5xx 分类 / 截断分类的 12 个反向验证
node scripts/turnbudget-mutate.mjs  # 注入块预算与台账缓存的 5 个反向验证
node scripts/scheduler-mutate.mjs    # 排空策略（阔批 / 免等 / 续跑）的 8 个反向验证
node scripts/catalog-mutate.mjs      # 模型目录来源 / 去重键 / pinned 优先 / 退化路径的 8 个反向验证
node scripts/retention-mutate.mjs    # 分级回收的 11 个反向验证（含「未提炼就打包」「打包不校验条目」「改写列表不备份」）
node scripts/autocommit-test.mjs     # 会话快照：间隔曲线 / 消息不是日期 / 会话链与折并 / 安全门 / 三类冷却与唤醒 / 延后与恢复 / 编译门 / 项目卡片的资格与三钟取新 / 目录槽位与工作区表 / 真仓库 commit-amend 与断链，57 项
node scripts/autocommit-mutate.mjs   # 会话快照的 20 个反向验证（含「别的会话折进我的链」「折并只改消息不暂存」「演练也提交」「冷却永远不生效」「编译失败照样提交」「无目录也算项目」「取单一时钟」）
node scripts/snapshot-mutate.mjs     # 弹窗、延后与项目墙的 8 个反向验证（延后无效 / 重播旧提交 / 存错键 / 按钮不延后 / 路由缺分支 / 不按目录归组 / 新库空白 / 卡片折不回去）
node scripts/e2e.mjs          # 真实归档会话（63.6 MB / 4063 轮）走完提炼 → 事实 → 主题
node scripts/livee2e.mjs      # 真实未归档会话（27 MB / 501 轮）同样走完整条路
node scripts/seqprobe.mjs <session-id>  # 打印该会话的 seq 水位线与 compaction 取证
node scripts/appendcheck.mjs <session-id> snapshot|verify # 证明日志前缀未被改动
node scripts/dupecalibrate.mjs # 在真实 facts.json 上标定重复阈值（不是测试，是判据）
node scripts/clustermetric.mjs # 在真实 facts.json 上打出聚类分布（不是测试，是判据）
node scripts/relevancecalibrate.mjs # 在真实库上重测相关性下限的落点（不是测试，是判据）
node scripts/backfill-usage.mjs # 从历史会话日志回填技能加载次数（--apply 才写；不是测试，是修复）
node scripts/reopen-truncated.mjs # 把「其实是被截断」的 PARSE_FAILED 会话放回队列（--apply 才写；不是测试，是修复）
```

全部离线跑，不发网络请求，不碰真实 store。测试里临时改了 `DSH_HOME` 或 `DSH_ARCHIVED_DIGEST_SKILLS`，所以不会往你真实的 `~/.dsh/skills` 里丢假技能。

记忆层的关键性质都配了**反向验证**——把实现改回错误的写法，对应用例必须变红。已验证的有：改回粗粒度分词会让三条用例红（同义复述被判为新事实）；让 `validUntil` 不落盘会让三条红；去掉检索相关性闸门会让「不相关查询返回 0 条」变红（它返回了全部 3 条）；去掉静默窗口会让「正在进行的会话不该被提炼」变红；去掉归档排除会让「实时清单不得包含归档会话」变红（它多吐了一条）；把流分片里的 `reasoning-delta` 改回写进 text 槽位会让 5 条红，忽略 `finish.reason` 会让 3 条红；让主题聚类的 `subject()` 无视显式主题名，会让「同一主题、毫无共同用词的两条事实必须聚到一起」变红（它裂成了 2 个主题）；把「截断后缩小输入」的循环停掉，会让「截断的提炼要缩小转录而不是只加预算」变红（它报 `MAX_TOKENS` 而不是成功）；把面板「一键整理」的确认框去掉，会让「整理必须先问过」变红；把记忆中心的分段开关删掉一个视图，会让「记忆中心提供三个视图」变红；把 `/organize` 路由的 `mergeSkills` 默认改回硬编码的 `true`，会让「不勾选就不该合并技能」变红（2 → 1），反过来固定成 `false` 会让「勾选了就必须真的合并」变红（`incrementaltest` 里另有 8 个 mutation 覆盖水位线与阈值）。

治理层同样做过反向验证。`rulestest.mjs` 的两条判据都是写完之后**先失败才补对的**：`rulesForContext` 原本只按裁决过滤、忘了滤掉 `status: 'disabled'`，于是「已停用的规则不得进上下文」一开始就是红的，修好才转绿——把 `const live = rules.filter(...)` 改回 `const live = rules` 该用例立刻复红。另一条更隐蔽：`applyAdjudication` 原本在 `prefer_a` / `prefer_b` 分支里**只记录赢家、不排除输家**，结果裁决等于没裁；因为两个分支对称，只测一边会让另一边漏网——现在四条裁决（A / B / 都保留 / 都暂停）各有一条断言，把 `prefer_a` 分支里的 `excluded.add(conflict.b)` 删掉会精确地让「prefer_a drops the loser」变红。

去噪的三条规则同样逐条变异验证过，但这里有个值得记的教训：**最初只在真实会话上断言，两条规则变异后依然全绿**——因为这台机器上恰好没有包含这些形态的抽样会话，规则坏了也没人发现。改成在 `selftest.mjs` 里用合成事件列表逐条钉住之后，删掉 `'goal_round'` 标签、把行内切割换成永不匹配的正则、或去掉压缩块跳过，各自都会精确变红（`survived the strip`）。断言不能依赖「本机碰巧有这种会话」。

行内切割那条还多一层：`isInjected` 只看消息前 400 字符，所以测试样本必须把通知放在 400 字符**之后**，否则消息整条被前置过滤掉、行内规则永远走不到，变异也就永远是绿的——这是断言覆盖不到的盲区，靠刻意构造 fixture 才补上。

技能归并的六种写法都被反向验证过（`scripts/skillmatchtest.mjs` 的 check 支持传函数，所以每条断言都真的执行，而不是「函数对象为真」）：body 忽略 description、coverage 改成单向、用逐对合并替掉并查集、存活者改按 slug 选、`bestHomeFor` 允许归到自己、`writeSkill` 取消防折——六种都会分别精确变红。

这里也有一个值得记的坑：**check 助手最初只接受布尔值，而测试写成了 `check(name, () => { ... })`**。函数对象恒为真，于是 6 个 mutation 里 5 个依然全绿，看起来「验证通过」其实一条断言都没跑。后来把 helper 改成能执行函数（并在内部 try/catch 把断言失败报告成 FAIL）才暴露出来——其中两条测试假设本身也是错的（交接包那一对真实分数是 0.514，不是我以为的 ≥0.62），修正后测试改用**真实技能数据**而不是手工缩写的样本。

同一类陷阱换了张脸出现在 hosttest 里：预览分段最初挑「第一个字节数够大的 present 会话」来做断言，而这台机器上 50 个可解码会话里有 4 个的助手文本压根没落盘，解码出来清一色是用户轮次。于是「两个说话人都要出现」这条断言时而红时而绿，取决于抽到哪个会话——和去噪那次是同一个病。现在 hosttest 会连探最多 12 个会话，直到遇到一个真有来回对话的才断言；探不到就退化成只校验形状。四种变异（失败不回报 id、分段被摊平、角色全写成 user、shownTurns 缺失）现在都精确变红。

权威加权也验过。`recall` 给 `searchFacts` 传 `authorityWeight: 2`，让「用户确认过的话」压过「模型猜的、但恰好词更像的一条」。这条测试刻意让低权威的那条**更贴题**：于是不加权时它以 `relevance` 领先，加权后必须被反超。把 `lib/facts.js` 里那行 `score += (authorityRank(factAuthority(fact)) / 6) * authorityWeight;` 注释掉，用例立刻报「the user-stated fact should lead once authority is weighted」；恢复后转绿。权重为 0 时必须与旧行为逐字节一致，这一条也一并断言，免得默认调用方被悄悄改排序。

## 五十六个实现上的坑（都已在代码里处理）

**一个 15 秒的刷新定时器会让无头测试永远不退出。** 面板加了轮询之后，
`node scripts/clienttest.mjs` 从 6 秒变成 240 秒超时：定时器让 node 的事件循环一直有活干，脚本跑完也不退出。修法不是删轮询，而是 `if (handle && typeof handle.unref === 'function') handle.unref();` —— 浏览器里 `setInterval` 返回数字、没有 `unref`，所以这行只在 node 里生效，正好是需要的方向。同类问题还有「测试里 `await` 一个永不 resolve 的 promise」和「忘了 `clearInterval`」，判断方法一样：看进程是「还在跑」还是「已经跑完但不退出」。

**zstd 日志是多帧追加的。** `zstdDecompressSync(整个文件)` 和流式解码都**只吐出第一帧**——一个 16703 字节的文件只解出 211 字节，看起来像"日志是空的"。正确做法是按 magic bytes `28 b5 2f fd` 切帧逐段解压（`lib/session-log.js` 的 `decodeZstdFrames`）。

**单条 `tool/result` 可以到 12958 字符。** 直接喂给模型会把上下文塞满，还会把 token 预算烧光在 glob 文件清单上。所以解析时只取 `user/message` 和 `assistant/message` 的 `text` 块，推理块和工具结果一律丢弃；再剥掉每轮注入的 `<system-reminder>`、`<available_skills>`、`<environment_context>` 整块。一个 174 轮、3.7 MB 的会话，去噪后送去提炼的正文是 14292 字符。

**自动清理的顺序必须是把 state 落盘再删。** `cleanupSession` 会**从磁盘重读** state 来判断这个会话到底提炼过没有；如果 `digestOne` 只在内存里 `recordDigest` 就去调它，读到的还是"未提炼"，于是被 `NOT_DIGESTED` 挡回去——而提炼本身是成功的，所以界面上一切正常，只有磁盘没被回收。这个 bug 一度存在，`scripts/selftest.mjs` 里的 `digestOne honours cleanupMode by itself` 就是为它加的回归（撤掉那行 `writeState` 该用例会红）。

**`document.documentElement.lang` 在客户端插件加载时还是空的。** locale 服务要稍后才写这个属性，而 `''` 不以 `zh` 开头，所以 `lang.startsWith('zh') ? zh : en` 会落到英文分支；更糟的是 `const t = pickCopy()` 只在工厂执行时算一次，整个会话就一直是英文。修法：改成每次取用时现读（`activeLanguage()`，空值按中文兜底，再看 `navigator.languages`），并把 `t` 换成 Proxy 让 `t.xxx` 每次解析当前语言——这样在设置里切语言不用刷新页面。`scripts/copytest.mjs` 把这条钉住了：撤掉修复该用例会红。

**宿主只在启动时快照客户端 bundle。** `dsh-client-modules` 用 `readFileSync` 在激活时读一次 `client.js` 缓存成 `record.bundle`，HMR 只重载 ESM 模块、不会重建客户端 combo。所以**改完 `client.js` 必须重启宿主**，否则浏览器拿到的还是旧代码，而且不会有任何报错。

**「会话」和「归档会话」不是一回事，这个差集会把功能整体架空。** 插件最初的取数口是 `workspace.json` 的 `archivedSessionIds`，而没有归档动作的会话永远不在里面——于是"边聊边攒记忆"完全不会发生，而且**不报任何错**：面板照常显示 77 条归档、进度正常、没有任何失败。实测本机 502 个会话里只有 77 个已归档，某天新写的 11 个全是 0 归档。修法是补一条实时通道（`listLiveSessions` + 静默窗口），并且在设计时确认了一个关键事实：**正在进行的会话，它在磁盘上的日志已经是完整的**（从一段运行中的会话解出 23609 个事件、含最后一句），所以实时提炼不需要任何会话钩子，只需要一个"日志不再变化"的静默判据。

**中文相似度不能用二元组。** 中文没有空格，二元组看起来是自然选择，但它对同义复述几乎失效：「日志要先按 magic 切帧」vs「日志需要按 magic bytes 切帧」只共享 `日志` 一个二元组，得分 0.33——低于任何合理阈值，于是同一件事会被反复 ADD 成多条。换成**单字集合**的 Dice 后同一对是 0.77，而无关句仍稳定在 0.05 以下。`scripts/memorytest.mjs` 里改了会红的正是这两条。

**检索必须有相关性闸门，不能只靠权重。** 原来的 `score = relevance*0.7 + strength*0.3` 里，一条完全不相干的事实也能靠强度拿到 ≈0.25 分，于是「这次查询没有命中」被表达成「返回全部事实，按新旧排序」——使用者看到一堆结果，却一条都不对题。修法是先过闸门再算分。

**对称相似度会系统性埋掉短查询，这是闸门调不动的原因。** `similarity` 是 Dice 系数，两边等权。2 个字的查询对上 60 个字的事实，上限就是 `2*2/(2+60)=0.06`——无论闸门调到多低，真正的命中都进不来；而把闸门调低，共享任意一个常用字的无关事实反而涌进来（实测 `技能合并` 的顶部是 0.139 的 `BDShipManager.cs:322 removeFromFolder?.onClick`）。修法是加一个**非对称**的 `coverage(query, text)`：只问「查询里有多少出现在候选里」（中文按二元组、拉丁按长度 ≥3 的整词），`relevance = max(coverage, similarity)`，相似度留着做并列排序。闸门随之从 0.12 抬到 **0.5**：实测真实查询 top 全是 1.00，无关查询 top 最高 0.12，0.5 落在空隙里。效果是召回变宽而非变窄——`交接` 19→43 条、`门禁` 16→36 条、`技能合并` 3→11 条，且顶部不再是那条无关的。

**主题标签会被聚类悄悄吃掉。** 事实带显式 `topic` 时本应自成一组，但代码在「没找到同标签的簇」后**继续走相似度分支**，于是两条讲同一框架的不同会话被并进一个簇，其中一条的标签消失。实测真实台账：27 个簇吞掉了 2–6 个不同标签，**515 条事实的 `topic` 指向一个台账上已不存在的标签**——图谱的归属边、主题检索全部静默匹配不到，界面上只是「主题数偏少」（68 个主题对应 90 个标签）。修法是显式标签**要么并入同标签簇、要么新开一簇，绝不落到相似度分支**：「相似度够高」和「同一个主题」不是同一个断言。真实台账 68→90 个主题、孤立标签 22→0、图谱悬空边 0。

**主题检索也在用同一把坏尺子。** 面板的 `findTopics` 用对称 Dice 比 `label + body`，下限 0.03，而真实的主题正文 **p50 是 2401 个字符**——一个两字查询对两千字正文的上限就是 `2*2/(2+body)`，于是标签被自己的正文淹掉。实测拿 67 个含中文标签的主题、各取标签里**第一段中文的前两字**去查（取 `slice(0,2)` 会把 `Unity …` 这类拉丁开头的标签截成 `Un`，那不是中文二元组，测出来全是假失败）：修前**只有 1 个主题能找到自己**，平均 0.5 条；改成 `coverage` + 正文权重 0.85 + 共用下限 `MIN_RELEVANCE = 0.5` 后 **60/67 找到自己**，平均 7.2 条，而 `紫菜蛋花汤` 仍然 0 条。剩下 7 个漏掉的标签都以动词「修复」开头，跟别的一堆「修复…」并列，落在默认 `limit=10` 之外——那是排序正确，不是检索不到。

**下限修好了，排序还在丢。** 记忆列表按相关性排完序，最后一行又 `out.sort(by digestedAt)` 整体重排了一遍——刚算出来的相关性顺序当场作废。这是预先存在的行，旧版本用 `hits/tokens` 时也有，但那时每个查询都返回 5 条、顺序本来就无意义，所以没人注意；下限一生效，顺序就变成能不能用的分界：实测 `门禁脚本` 有 3 条记忆都是 1.00，面板却把一条 0.67 的排在第一，最佳匹配落在**第 4 位**。改成只在浏览（无查询）时按日期排。

**一个汉字查不到自己。** `coverage` 从查询里生成 2-gram，单字查询于是得到**单字单元**，而正文侧多字连段只会生成 2-gram——`{"帧"}` 与 `{"帧校","校验"}` 永远不相交。实测 `禁` 在 44 条 live 事实里出现过，检索返回 **0** 条；`门`、`键` 同理。修法是单字单元改与正文的**字符集**比对。修后 `帧` 5→20、`门` 1→20、`禁` 0→20，而不存在的字（`鱻`/`鬻`/`龘`）仍是 0。这条影响了四个调用点（事实检索、召回的 facts 与 memories 两层、面板记忆列表、主题检索），因为它们共用同一个 `coverage`。

**面板的记忆列表和召回用的是两套打分。** `memories()`（记忆中心那张表）当时还留着旧的 `hits / tokens` 比值，和上面召回层已经修好的 `coverage` 不一致：查「烘焙面包温度」会返回一条「Unity 字体体积优化与商用授权核查」，因为它恰好共享一个二元组且地板是零。改成与召回层同一个 `relevanceOf` 加同一个下限之后，同一个查询返回 0 条、`门禁脚本` 仍返回 8 条。教训是**一个指标在两条路径上各写一遍，迟早只修好一条**。

**记忆层用比值打分，等于没打分。** 会话记忆原来按 `hits / tokens` 排，这是个比率、没有绝对下限：记忆越长分越低，所以**任何查询都返回 5 条**，且最短的那条永远第一。实测 `技能合并` 的最高分是 0.009（一条讲 autosave 提交的记忆），`godot 网格` 命中的 29 条全在 0.011–0.012。改用 `relevanceOf`（`coverage` 与 `similarity` 取大）+ 共用下限 `MIN_RELEVANCE = 0.5` 后，无关查询从「5 条」变成 0 条。当时曾给它单独定过 0.35，理由是「记忆覆盖整段对话、标题更凝练」；后来实测这个更松的数**一次都没多放过一条**（十个校准查询命中数逐一相同），所以合并成一个。

**「原文里能搜到」以前是假承诺。** 深层召回只从浅层的命中里推会话 id，于是一个只出现在归档原文里的词——一句引用、一段代码——既不属于任何事实也不在任何摘要里，就永远没有入口。旧测试之所以一直绿，纯粹是上面那条「记忆层无条件返回 5 条」的副作用凑出了一个候选。修法是浅层没能命名任何会话时，按字符预算（`DEEP_SCAN_CHAR_BUDGET`）扫一遍归档，命中才占名额，并在返回里标 `deepScan: true` 说明这条证据比命中事实弱。

**「扫一遍归档」写出来了，但它一次都没真正跑过。** 深层扫描的门限用了 `MIN_RELEVANCE`，而它只在 `lib/facts.js` 里是模块私有的，`index.js` 从来没有 import——`shareFound(...) < MIN_RELEVANCE` 于是对一个未声明标识符求值抛 `ReferenceError`，而这一行恰好包在 `try { } catch { /* 坏归档不该毁掉整次召回 */ }` 里，异常被**静默吞掉**，于是每个归档都被当作"没命中"，`deepScan` 恒为 `false`。修法是把常量导出并 import 进来；但真正的教训是那条注释本身在包庇 bug——为「一个坏归档不该失败」加的 catch 同时吞掉了「代码写错」这类错误，而两者都不报错。判据是能在真机上跑的：`WW.defineConfig` 只存在于某一个归档里，修前 `excerpts=0 / deepScan=false`，修后 1 条摘录、`deepScan=true`。

顺带还暴露了那条深层召回测试的三个问题：它的 fixture 把查询词**也写进了一条事实**，所以事实层就答完了、扫描从未触发；它断言的是短语出现在摘录里，而旧实现靠「记忆层无条件返回 5 条」凑出了候选——也就是说这条测试从来没有测过它名字里说的那件事。现在 fixture 给转录加了一句只属于原文的内容（`28 b5 2f fd` 帧偏移），并先断言**事实层与记忆层都答不出来**，再断言 `deepScan === true`——把扫描从"可选优化"变成这条用例的前提。另加一条反向用例：`量子引力波` 与某段原文恰好共享一个二元组（`引力`），扫描门限若退化成"任意一个 needle 出现"就会把它当成命中，所以现在两条断言（"扫到了"与"没乱扫"）双向钉住。


**三个下限、三条打分路径，各自说了算。** 上面每修一处「没有下限」，就多出一个局部常量：事实层 `MIN_RELEVANCE = 0.5`、记忆层 `MIN_MEMORY_RELEVANCE = 0.35`、主题层 `TOPIC_MIN_RELEVANCE = 0.5`，打分公式也各写一遍（事实层 `max(coverage, similarity)`、记忆层 `coverage`、主题层 `max(label 全额, 正文 × 0.85)`）。这套安排有两个结构性毛病：三个都叫「相关性下限」的数会各自漂移，最后**最松的那个悄悄变成真正的策略**；而且没人能重测它们——要先读三个文件才知道每层的「相关性」到底指什么。

修法是把文本度量和下限一起搬进 `lib/relevance.js`，对外只留一个入口 `relevanceOf(query, text)`（`coverage` 与 `similarity` 取大）和一个下限 `MIN_RELEVANCE`；`lib/facts.js` 保留同名 re-export，所以既有 import 全部不动。三层现在只在**打分公式**上不同（主题层给正文降权 0.85），下限逐字相同。

合并的依据是测出来的，不是想出来的：在真实库（94 条记忆）上拿十个查询（八个真主题 + 两个故意的废话）逐一对比，**0.35 与 0.5 的命中数完全相同**（8/3/15/1/1/64/5/0/0/0）。那个更松的数一次都没多放过一条——它只是对同一把尺子的第二种意见。合并后再跑同样的十个查询，事实、主题、记忆三层的命中数与合并前逐项一致。重测工具是 `scripts/relevancecalibrate.mjs`，它会把三层的分数带打出来，并直接对比新旧下限是否还等价。

守这条不变量的是 `memorytest` 里的一条结构性断言：`lib/facts.js`、`lib/consolidate.js`、`index.js` 都**不得**自己声明相关性下限，且必须引用共用的那个；两个已删除的名字（`MIN_MEMORY_RELEVANCE`、`TOPIC_MIN_RELEVANCE`）也不得再出现。把 `export const TOPIC_MIN_RELEVANCE = 0.5;` 加回 `lib/consolidate.js`，它会精确变红：`lib/consolidate.js must not declare its own relevance floor`。
**`open` 类事实的剪枝器从来没生效过。** `pruneStaleFacts` 用 `strengthOf < STALE_FLOOR` 判定，而 `strengthOf` 把 corroboration 和 use 加在 decay **之后**，于是下界是 `corr + use` 而不是 0：6 年前的 open、两个来源，强度 0.178，永远高于 0.13。整库 402 条 open 一条都剪不掉，而它们全都超过 45 天未关闭。修法是加一条独立的年龄门 `OPEN_MAX_AGE_DAYS = 60`（`open` 是待确认项，过期就是噪音），命中的行标 `reason: 'age'` 与强度门区分开。

**推理通道会泄进正文，而且「被截断」会被当成「成功」。** `import('@deepseek-ai/dsh-llm')` 从插件位置解析会抛 `ERR_MODULE_NOT_FOUND`（profile 的 `node_modules/@deepseek-ai/` 下只有 `cosmokit` 和 `schemastery`），所以实际跑的是包内自带的降级 assembler。它最初把**所有** `*-delta` 都追加进同一个字符串，于是模型的思考（"We need produce JSON only. Need compress session…"）被当成回复正文，JSON 解析必然失败——表面症状是「模型没返回 JSON」，真因是分片归类错了。修法是按 `${index}#${分片自身声明的类型}` 建槽位，并且认 `finish.reason`：`reasoning-delta` 永远进不了 text 通道，`max-tokens` 会被如实报成截断而不是成功。`scripts/assemblerprobe.mjs` 打印真实分片形状，`scripts/assemblertest.mjs`（27 项）把这两条钉住——把 reasoning 改回 text 会让 5 条红，忽略 `finish.reason` 会让 3 条红。

**Windows 路径原样写进 JSON 就是一个坏转义。** 模型把 `"cwd": "D:\\DeepSeekHarness"` 写成 `"cwd": "D:\DeepSeekHarness"`，而 `\D` 不是合法 JSON 转义，`JSON.parse` 报 `Bad escaped character in JSON at position 228`——整个会话的记忆就这么没了，日志里只留一句「不是 JSON」。修法是修好而非放弃：已知转义（`" \ / b f n r t`）和 `\uXXXX` 原样保留，其它反斜杠一律补成真转义。另外输出被截断时会按预算阶梯重试（更大 `maxTokens`），而不是直接判失败。

**「聚合」这个功能会静默地完全不聚合。** 主题是把事实聚成尽量少的几块，但它不报错：面板上「156 个主题」看起来像是聚得很细，实际是 `127` 个主题各含一条事实——等于没有聚合。两个独立原因叠在一起：① 拿候选事实去和「簇内所有成员拼起来的长文本」比相似度，簇越大分母越大、越难加入，正好反了；② 跨会话讲同一件事的两句话常常不共享任何字（「碰撞体穿透」vs「ShipHullCollision 扫掠」），字面相似度永远过不了阈值。修法是**最近成员比较**加**每个事实带主题名**（取自该会话记忆的标题，老台账整合时回填），同一台账变成 `188/188` 个事实进入 7 个多事实主题。判据是能在真实文件上跑的数字：`node scripts/clustermetric.mjs`。

**被截断时加大预算是错的，该缩小输入。** 有一个真实归档会话连续三次失败：`output hit the maxTokens=8000 ceiling and was truncated (reasoning 17853 chars before the answer)` —— 8000 的输出预算全花在思考上，一个答案字符都没写出来。原来的重试只是在 `MAX_TOKENS_CEILING = 8000` 内翻倍预算，对这种「思考占满预算」的情况，加预算只会买到更多思考。修法是**反过来缩输入**：`lib/digester.js` 保留解码后的事件列表（`read.eventList`），遇到 `MAX_TOKENS` 就把 `maxSourceChars` 减半重新抽取正文再试，下界是 `max(1500, 25%)`；要思考的东西少了，答案才装得下。同一个会话缩到 6628 字符后一次性成功。回归在 `selftest.mjs` 的「a truncated digest shrinks the transcript instead of only raising the budget」，停掉这个循环就会红。

**改 `touch cordis.patch.yml` 不会重载插件，看起来"验证通过"其实跑的还是旧代码。** 在 `index.js` 里加 `const BUILD = 'xxx'` 并让 `/status` 返回它之后才看清：`touch` 只改了 mtime，宿主仍在跑旧模块图（`build: undefined`）；**必须改文件内容**（哪怕追加一行注释）才会触发 watcher。这条元缺陷会让所有"修完再验一遍"的结论都不可信，所以 `scripts/reload.sh <build> <port>` 会改内容、等待、并断言 `/status` 里的 `build` 与传入值一致，不一致就报错退出。

**进行中的会话在线，"已清理"的会话不在线，两者都会被算成"丢了"。** `findSessionDir` 只在 `sessions/<slug>/<id>` 里找，所以已经清理到 `trash/` 的会话找不到——面板于是显示「38 缺失」，和「38 段对话被弄坏了」在界面上完全无法区分，而这 38 个其实都还能恢复。修法是 `trashedSessionIds()` 去 `trash/` 里反查，并且要同时认两种目录名（trash 目录名过了 `sessionSlug()`，`session-` 前缀被剥掉了，真实名形如 `01231136-…-1793096037689`）。修后 39 present + 38 cleaned + 0 missing = 77。`selftest.mjs` 里三条用例钉住这个分区。

**只有部分记忆的会话，既不能删也不能再提炼——除非你特意开一扇门。** 增量提炼只会记到当前水位线，所以那种会话的完整内容还没进记忆；`cleanupSession` 因此加了 `PARTIAL_DIGEST` 门禁拒绝删它。但只看这一条会制造死角：`needsDigest` 原本用 `if (session.digestedAt) continue`，于是这个会话**永远拿不到一次完整提炼**，永远停在"不能删、不再提炼"。修法是判据改成 `if (session.digestedAt && !partial) continue`。

**一个阈值高于整条分布，就是一段永远不会执行的代码。** `SKILL_AUTO_MERGE_THRESHOLD = 0.62` 看起来很保守，实测全库 526 条技能的**最高**最近邻相似度是 `0.612`——所以「自动合并」从上线起就没触发过，而且在这套库上永远不可能触发。更麻烦的是这种缺陷**完全静默**：没有报错、没有日志、测试也是绿的（因为测试用的是自己造的相似对）。发现它的唯一办法是把整条分布打出来：`>=0.9:0 / >=0.8:0 / >=0.75:0 / >=0.7:0 / >=0.65:0 / >=0.62:0 / >=0.6:3 / >=0.55:21 …`。同样的形状也出现在「记忆没被使用」上：`34 / 74,779` 次调用，其中 19 次还是我自己写的探针——**功能是否被用，是可以量的，不要猜**。

**第一次用探针量这条分布时，量出的结论是反的。** 我传了 `skillSimilarity(bodyA, bodyB)`，得到「全库 0 对相似、517 个独立簇」——和肉眼可见的 10 条同义技能直接矛盾。真签名是 `skillSimilarity(entryA, entryB)`，内部再调 `skillBody(entry)`，而 `skillBody` 对非对象直接 `return ''`，于是 `similarity('','') === 0`。**当测量结果与肉眼观察冲突时，先怀疑探针**：这次的错是「打了个恒为 0 的函数」，它的输出恰好长得像一个结论。

**变异锚点在文件里出现两次，变异就等于没做。** `if (existing !== null && !existing.includes(MIRROR_MARKER)) {` 在 `lib/memory-store.js` 里出现两次（写路径 `mirrorSkill`、撤下路径 `unmirrorSkill`），`String.replace` 只替换第一处：写路径被改了，撤下路径原样，行为完全不变，于是变异报 `MISS`。修法是把锚点加长到含只有撤下路径才有的下一行。**规矩**：做文本变异前先数 `orig.split(from).length - 1`，大于 1 就必须加长锚点。

**给测试的假 ctx 加新钩子，会连带炸掉别的门禁脚本。** `registerHooks` 用了 `ctx.on(...)` 与 `ctx.inject(...)` 之后，`tiers-test` 的 stub 没有这两个方法，`apply()` 直接 `TypeError: ctx.on is not a function`，整套 18 条用例全红——看起来像功能回归，其实是 stub 落后。同一轮还踩到第二个：工具从一个变两个之后，`tools.register` 用「后注册覆盖」的写法只留下最后一个，于是 `tiers-test` 拿去调 `recall` 的是管理工具，报 `unknown action`。两个都改成**按名字**取（`registeredTools.get('memory_recall')`）才稳。

**三条「永远为真」的断言，都是自己写出来的。** ① `typeof skills.json?.visible === 'number'`——任何数字都过，把 `visible` 写成常量 `true` 也咬不住；② 给 GET 路由加 `req.method !== 'GET'` 守卫并写一条「GET 不能撤下技能」的断言——测试 harness 的 GET **不带 body**，`apply` 永远 false，守卫删掉照样绿；③ 给 op 的 `apply = false` 默认值做变异——路由**总是显式传** `apply`，默认值只影响工具直调，和路由断言无关。三条都改成了「断言那个真的决定行为的表达式」。

**把「路由次数」当成「运行次数」，会在一夜之间把一个库判死。** 这是本轮最贵的一个 bug：一次提炼在 fallback 链上依次试最多 4 条路由，`recordFailure` 记的 `attempts` 是「试了几条路由」，而 `needsDigest` 拿它跟「最多重试 3 次」比。于是**一个晚上的网络故障 = 4 次失败**，第二天 151 个会话被永久拉黑，`state.json` 里 185 个 `failed` 从此不再被扫——每个会话都明明被尝试过。教训有两条：① 一个计数器如果同时被两种含义复用，它的名字必须写成其中一种（现在明确记 `runs` = 真跑了几晚，`attempts` = 今晚试了几条路由）；② **失败要按性质分类，不能按次数分类**：`TRANSPORT` / `TIMEOUT` 这类瞬时错误重试一百次也是对的，`PARSE_FAILED` 一次都不该再试。

**「用词相近」不是「同一件事」，而且这个差距可以量出来。** 相似度 ≥ 0.40 的技能对有 124 对，但其中「`stepCoverage ≥ 0.5` 或 `score ≥ 0.55`」的只有 **1 对**——也就是说这个区间几乎全是**词汇巧合**（共享 git remote 术语的两件毫不相干的事）。直接按 0.4 合并会把 A 的教训埋进 B 的名字里，比不合并更糟。修法是加两层收紧：幸存者取**中位数**（medoid，而不是「细节最多」，那只是词多的那个）、成员必须与 medoid 直接相似（complete linkage，切断 A≈B≈C 的链式搭桥），再加一条按 p10 标定的程序地板。**判据必须在真实分布上标定**：全库 `stepCoverage` 的上限只有 0.507，谁把地板设成 0.5，谁就又造了一条永不触发的线。

**「等一会儿」和「别做了」必须是两种回答，而且各自要有唤醒条件。** 第一版快照只有 `skip`：文件在写就跳过、没改动就跳过、编译失败也跳过——结果是三种完全不同的情况在面板上长得一模一样（都只是「没提交」），而且每一种都会被定时器每 30 秒重新问一遍。加冷却时必须同时写下「它怎么醒」：正在写看静默、没改动看树、编译失败看钟。缺了唤醒条件就是永久挂起（`no-changes` 若只看钟，改完文件要等满 10 分钟）；缺了冷却就是空转（一次编译失败会在下一次 tick 立刻再编译一遍）。测试要分别钉住三件事：冷却期间不再动、唤醒条件满足就立刻继续、安全门优先级高于冷却。

**绝不要用 PowerShell 的 `Get-Content` / `Set-Content` 改含中文的 UTF-8 源码。** 这条代价最大：为在 `scripts/hosttest.mjs` 里追加一个 import，用了 `(Get-Content .\f -Raw) -replace ... | Set-Content -Encoding utf8 .\f`——PS 5.1 的 `Get-Content -Raw` 按 **ANSI/GBK** 解码 UTF-8，中文全变乱码，`Set-Content` 又把它写回，文件从此 `SyntaxError`，并且被加了 BOM。逆向恢复只到八成：把乱码字符逐字按 GBK 反查回字节能还原大部分（`unknown chars: 0`），但 3 字节 UTF-8 与 2 字节 GBK 的**长度错位**会永久吃掉每个中文字符串结尾前的一两个字，59 行需要逐个重建；用 `git show HEAD:` 的原文按 ASCII 骨架匹配能救回老行，剩下的必须手写。**正确的批量改文件方式**：`edit` 工具，或 node 脚本 `readFileSync(..., 'utf8')` + `writeFileSync`。同一族的坑还有：PowerShell here-string 里含 `)` 的 JS 会被 PS 解析坏（`SyntaxError: missing ) after argument list`），**调试脚本一律先落盘再跑**。

**「失败」这个词掩盖了两种相反的处置。** 上游把「账户没余额」和「限流，请 7 秒后重试」都报成错误，但对重试策略来说它们方向相反：前者等一分钟再来还是不行（要充值），后者等一分钟就好了。一开始它们都落在「未知码 → 跑几次就停」，于是两个没余额的路由被当偶发错误反复捶，而真正瞬时的 429 又按 15 分钟的节奏排队。修法是**按处置分类，而不是按是否失败分类**：余额类固定 6 小时且永不放弃（充值就该复活），429 从 60 秒起退避。判据是「人做了什么会让它变好」——充值、等待、还是改代码。

**状态查询被当成导出用。** `working_memory status` 一次返回 48 KB：400+ 个已提炼会话 id，加上 215 条失败详情（每条带 4 段 `attemptLog`），结果直接溢出成临时文件。读的人真正要的是「有没有坏、坏在哪」——计数加按失败码聚合就够。同一个形状还有个更隐蔽的版本：注入块里**永远**有一段空的 `## 规则约束`，因为 `recall()` 在没有任何规则时也会返回这个标题，于是「块非空」被当成了「有东西可注入」，每轮白付两行。两条的修法一样：**默认答案要按「回答问题的成本」设计，细节交给显式参数**（`detail: true`），并且判空要看内容，不要看外壳。

**手上打的字，可能不是你以为的那个字。** 给「批次结束后立刻续跑」写源码门禁时，我手写了一条正则去匹配 `if (backlogPlan.again) lastRunAt = 0;` 这一行，它在明显含有这行的源码上返回 `false`——因为中文输入法把括号打成了**全角** `（）`。全角括号在正则里只是普通字符，于是这条断言永远不匹配、永远为假，看起来却像「代码确实没写这句」。更阴的是同一段里 `indexOf` 找同一个词返回了 `100647`（找到了），两个结果互相矛盾，我才去逐字看 `charCodeAt`：源码里是 ASCII 的 `41`，我正则里那个是 `65289`。**规矩**：门禁里的字面量不要手打，用 `includes` / `indexOf` 做子串判断，或者先核一遍字符码；同一段文字里「找得到」与「匹配不上」并存时，先怀疑输入法，不要怀疑代码。

**把「一对」写成「一组」，多出来的那几行会静默消失。** 批量打补丁的脚本里，每条编辑是 `[from, to]` 二元组，我在其中一条后面顺手多写了两行（想把「注释 + 分支」一起插进去），结果解构只取前两项，剩下的**没有报错、没有警告**，直接从输出里消失：`lib/route-health.js` 里于是只剩一句注释、没有对应的 `SERVER` 分支。它表现为「测试红了，但代码看着是对的」——注释在、名字在、就是没执行。**规矩**：多行插入先用 `join(NL)` 拼成一个字符串再当 `to`；补丁脚本对每条编辑断言锚点命中的次数，改完立刻 `node --check` 并 `grep` 关键行是否真的落盘。

**去重键写错，会让「没有可选模型」变成真的。** 路由候选列表去重时用的是 `out.some((route) => route.provider === providerId)`——按 provider 判重，于是同一 provider 的**第二个**模型被判为重复、直接丢弃。配合「每个 provider 只取第一个模型、最多 4 个 provider」，一台机器上四个 provider 里两个没余额、一个限流、一个 400 的时候，结果就是「没有可用模型」，而能用的模型就排在同一个 provider 的第二行。**判重键必须包含被选择的那个维度**：这里选的是模型，键就得是 `provider|model`；按上层维度判重，等于把下层的所有选项折叠成第一个。

**`routeHandler(ops)` 里没有 `ctx`。** 新增 `/models` 路由时，最自然的写法是直接把 `ops.modelOptions()` 的实体搬进 `case` 里，于是写成 `const llm = await resolveLlm(ctx)`——路由处理函数的参数只有 `ops`，`ctx` 不在作用域里，请求直接 500。而 `node --check` 是过的（这是运行时 `ReferenceError`，不是语法错误），测试报的也只是「/models 没答话」。**规矩**：HTTP 层只能通过 `ops` 做事；需要 `ctx` 的逻辑写进 `buildOps(ctx, …)` 里再挂到返回对象上。同类教训是路由里引用了只在 `try` 块内声明的 `url`——同样是 `ReferenceError` 伪装成 500。



**单次 heredoc 超过约 4 KB 会被截断，而报错在最后一行。** 用 `cat > lib/git.js <<'ZEOF'` 一次写 250 行时，bash 只报 `here-document at line 1 delimited by end-of-file (wanted 'ZEOF')`，文件停在 `/** Line `——前 4 KB 是好的，后面全没了，`node --check` 报的是「文件末尾的 `/**` 不完整」，看起来像语法错误。**规矩**：长文件分块 `>>` 追加（每块 < 4 KB），每次追加后立刻 `node --check`；写完 `grep` 一下文件的最后一行确认是预期的结尾。

**`ops_bash` 会把命令里的双反斜杠折成单反斜杠，于是「写进文件的换行」变成真的换行，而正则里的转义变成字符类。**一次给面板补 CSS 时，脚本里写的是 `"…\\n…"`，落盘后变成真的换行：`const viewCssConst = "` 后面直接断行，`node --check` 报 `SyntaxError: Invalid or unexpected token`。同一天给测试补一条「源码里必须有这行」的检查，`/expanded\\[row\\.id\\]/` 落盘成 `/expanded[row.id]/`——字符类，永远不匹配，于是检查恒假但**不是**恒红：它只会静默失败。**规矩**：需要换行就写反引号模板串或 `String.fromCharCode(10)`；门禁里的字面量用 `includes()`，不要把需要转义的正则塞进 heredoc。

**打包之后目录不存在，并不等于会话丢了。** 归档清单里有 121 个 id，其中 107 个的目录早就不在磁盘上（更早的清理删过）——面板原本把这 107 个和「文件被误删」显示成同一个样子：缺失。而按新做的分级回收，打包本身就会删掉源目录，于是**每一次正常回收都会看起来像一次数据丢失**。修法是让行自带 `packed: true, recoverable: true` 与 `packFile`，与真正的 `present: false` 分开；`retention-test.mjs` 里有一条用例专门钉住「已打包的会话不在 plan 里再走一遍阶梯」。

**删源之前的校验必须是「真的读回来」，而不是「我写过了」。** 打包的代码第一版是 `packDir(...)` 之后直接 `fs.rm(dir)`，理由很自然：`packDir` 返回 `ok: true`。但 `ok` 只代表写文件的调用没抛异常，不代表这个 tar 能被解开——条目数少一个、gzip 流截断，`ok` 都是 true。现在的顺序是：写 tar → `countEntries(archiveFile)` 与写入时记录的条目数比对 → 不一致就 `ARCHIVE_UNVERIFIED` 并**保留源目录**。同理，恢复时的 `unpackFile` 遇到绝对路径、盘符或 `..` 段会一个字节都不写（`UNSAFE_ENTRY`）——先验证再落盘，和先落盘再补救，是两种不同的信任模型。

**同步的 `check()` 包不住 async 用例，而且它会在全绿之后再崩。** `retention-test` 的 harness 一开始是 `function check(name, body) { const detail = body(); … }`，两条 async 用例照常传函数进去，于是 Promise 的 rejection 逃出了 try/catch：输出先打印完整的 `all 27 checks passed`，之后进程才带着 `ENOENT: rename … retention.json.tmp` 崩掉——**看起来是通过了**。根因是那两条用例 await 了临时目录里已经删掉的路径。改成 `async function check` + 每处 `await check(` 之后，失败会在该行如实报出。

**`git commit --amend` 不暂存，就只是改了最后一条消息。** 折并分支最初写的是「读旧消息 → 合并 → amend」，看起来对：`amend` 确实把旧提交换成了新的。但被折的那次改动**还在工作区里**，于是提交消息描述的东西并不在提交里。测试第一版只数提交条数，也就一路绿。现在折并前先 `git add -A`，断言同时查 `git status --porcelain` 为空和 `b.js` 真的出现在 `HEAD` 的树里。

**「会话在哪个目录工作」不能从会话目录名反推。** `sessions/<slug>/<sessionId>` 里的 slug 是把路径拍平后的结果（`--D-DeepSeekHarness--`），逆不回去；`workspace.json` 里按 uuid 存着路径，但会话到 uuid 的映射不在那里。唯一可信来源是 `$DSH_HOME/storages/session_projcache.json` 的 `tables.sessions[<id>].identity.cwd`。这也是为什么快照在拿不到 cwd 时返回 `unknown-workspace` 而不是猜一个目录——猜错就是把提交写进别人的仓库。

**约束不是事实，所以它不该待在事实台账里。** 提炼原本只产出 `facts` 与 `skills`，于是「别用 sed 改文件」这种话被存成一条 `decision` 事实，和「这个仓库用 pnpm」躺在一起。结果是个死结：事实靠相似度取，而用户说「继续」时相似度是 0，规范就永远不出现。改法是把「做法」单独放进规则台账（`rules.json`），它有权威链、有硬/软之分、有预算——**两类东西混在一起时，你甚至无法表达「这条每轮都要出现」**。

**注入块不能只由相似度触发。** `if (topical === 0) return decision;` 这行看起来是「没命中就别打扰」，实际效果是「短指令永远拿不到长期记忆」——而短指令（「继续」「做完它」）恰恰是最需要知道上下文的时候。现在常驻段独立于召回判断：有规范就注入，召回为空只是少一段。附带一条：`recall()` 的 block 在无规则时也会返回 `## 规则约束` 标题，所以「block 非空」从来不是「有内容」。

**没有托管句柄的 `setTimeout` 会在插件卸载后照样跑一趟。** `startRetention` 的首跑定时器写在 `ctx.effect` 里却没有保存返回值，于是卸载时清不掉：每个 `apply()` 挂载的测试都要多等 45 秒（`node scripts/standing-test.mjs` 实测 45.159s → 改后 0.175s），真机上则是「插件已经禁用，四十五秒后仍然动了一次你的会话列表」。凡是在 effect 里起定时器，句柄必须存下来并在清理函数里清掉。

**schema 写的是对象，模型答的是字符串，于是每一条都被静默丢掉。** `constraints` 在提炼提示里声明成 `[{ action, strength }]`，但模型经常直接返回 `["提交前先跑门禁"]`。原来的 `normalizeConstraint(raw)` 只读 `raw.action`，读到 `undefined` 就 `return null`——**不报错、不记账、不提示**，而提炼结果看起来一切正常：文本就在上面，规则台账却是空的。凡是从模型收结构化数据，入参先做「字符串 → 等价对象」的归一，再走字段校验。

**同一个键，两处各写一半，就永远对不上。** 会话标识在 `session/event` 里是 `session.id`、在 `agent/pre-step` 里是 `agent.session.header.id`（真实宿主用的就是后者），两处各写自己的回退链，看起来都「兼容」，实际取值不同——于是压缩后的重锚一次也没触发过，而单元测试用 `{ id }` 形状的假会话，一直是绿的。修法是把取值收敛到唯一一个 `sessionKeyOf(session)`，并让测试用**真实形状**再跑一遍。

**同一批规则，被两个注入块各讲一遍。** 常驻段列出规则，而 `recall()` 的 block 自带一段 `## 规则约束`——同一轮里模型读到两遍、两种格式，预算按两份算。修法是让召回块在常驻段已经注入时剥掉自己的那一段（`dropRules`），并用「`## 规则约束` 不出现、规则只出现一次」这样的**计数断言**钉住，而不是只断言「有规则」。

**测量脚本必须和提炼用同一套去噪，否则量出来的是注入文本。** 第一次跑 `standing-metrics.mjs` 得到「33% 的用户消息像规矩」——因为系统提醒、技能目录、后台作业通知、子代理回执全都以 `user/message` 到达，还带着「必须」「每次」这类词。同一份去噪逻辑（`lib/session-log.js` 的 `stripInjectedText`）必须被提炼和测量共用：两边各写一份，就会出现「提炼很干净、测量很吓人」这种谁也解释不了的分裂。改完降到 24%（上界）/ 1%（下界）。

## 许可

MIT
