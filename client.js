/**
 * dsh-archived-digest — Client half.
 *
 * One row in the shell's left sidebar (`sidebar.panellist`) plus the keyed center
 * page (`main`). The page has three jobs, in the order the user needs them:
 *
 *  1. show what the archive is costing (sessions × bytes),
 *  2. let the user pick exactly which archived sessions to distil — the manual
 *     path, which is the whole reason this is a panel and not a cron script,
 *  3. switch the automatic pass off.
 *
 * It also reads the store (memories / skills) so the result is inspectable
 * without leaving the GUI.
 */

window.__ModuleLoader__.load({
  id: 'dsh-archived-digest',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const PANEL_ID = 'dsh-archived-digest';
    const NS = 'dsh-archived-digest';
    /**
     * Sits after the built-in 插件 (0) / 自动化任务 (10) rows and after
     * github-manager (11), ahead of Jet Hub (20) — the same top-left group.
     */
    const PANEL_ORDER = 12;
    /** Document-relative: the GUI is served with <base href="./">. */
    const API = {
      status: 'api/dsh-archived-digest/status',
      sessions: 'api/dsh-archived-digest/sessions',
      memories: 'api/dsh-archived-digest/memories',
      memory: 'api/dsh-archived-digest/memory',
      skills: 'api/dsh-archived-digest/skills',
      skill: 'api/dsh-archived-digest/skill',
      quota: 'api/dsh-archived-digest/skills/quota',
      run: 'api/dsh-archived-digest/run',
      settings: 'api/dsh-archived-digest/settings',
      models: 'api/dsh-archived-digest/models',
      autocommit: 'api/dsh-archived-digest/autocommit',
      digest: 'api/dsh-archived-digest/digest',
      cleanup: 'api/dsh-archived-digest/cleanup',
      forget: 'api/dsh-archived-digest/forget',
      stop: 'api/dsh-archived-digest/run/stop',
      facts: 'api/dsh-archived-digest/facts',
      topics: 'api/dsh-archived-digest/topics',
      recall: 'api/dsh-archived-digest/recall',
      forgetFact: 'api/dsh-archived-digest/fact/forget',
      live: 'api/dsh-archived-digest/live',
      liveDigest: 'api/dsh-archived-digest/live/digest',
      rules: 'api/dsh-archived-digest/rules',
      space: 'api/dsh-archived-digest/space',
      organize: 'api/dsh-archived-digest/organize',
      archiveIdle: 'api/dsh-archived-digest/archive/idle',
      archive: 'api/dsh-archived-digest/archive',
    };
    /** Mutating fetches must carry this (server-side CSRF fence). */
    const MARKER = { 'x-dsh-archived-digest': '1' };

    // ── copy ───────────────────────────────────────────────────────────────
    const COPY = {
      zh: {
        entry: '工作记忆',
        title: '工作记忆',
        subtitle: '长期保留每个会话的完整原文，并把结论提炼成记忆、事实台账与可复用技能；支持从粗到细的多级检索。',
        loading: '加载中…',
        reload: '刷新',
        tabOverview: '总览',
        tabSessions: '会话',
        tabMemories: '记忆',
        tabMemory: '记忆中心',
        tabMaintain: '维护',
        tabTopics: '主题记忆',
        tabFacts: '事实',
        tabSkills: '技能',
        tabLive: '进行中',
        tabRules: '规则',
        rulesHint: '规则约束上下文：硬约束（必须 / 禁止）永远注入，不会被预算裁掉；规则生效不等于授权执行。',
        rulesEmpty: '还没有规则。规则由提炼产生，或通过 working_memory 工具的 rules 动作添加。',
        ruleReload: '刷新',
        ruleWorking: '处理中…',
        ruleDone: '规则已更新',
        ruleStatActive: '生效中',
        ruleStatCandidate: '待确认',
        ruleStatConflicts: '冲突',
        ruleConflictTitle: '规则冲突',
        ruleConflictOpen: '未裁决',
        ruleConflictDecided: '已裁决',
        ruleSideA: 'A',
        ruleSideB: 'B',
        ruleConflictNote: '裁决不删除规则，双方与版本都会保留；它只决定本次上下文带入哪一条。',
        ruleApprove: '确认生效',
        ruleWithdraw: '停用',
        ruleTypePreference: '偏好',
        ruleTypeBoundary: '边界',
        ruleTypeWorkflow: '流程',
        ruleTypePrinciple: '原则',
        ruleStatusActive: '生效',
        ruleStatusCandidate: '待确认',
        ruleStatusDisabled: '已停用',
        ruleStrengthMust: '必须',
        ruleStrengthMustNot: '禁止',
        ruleStrengthPrefer: '优先',
        ruleStrengthSuggest: '建议',
        ruleResolveA: '采用 A',
        ruleResolveB: '采用 B',
        ruleResolveBoth: '都保留',
        ruleResolveNone: '都暂停',
        tabSettings: '设置',
        // overview
        statArchived: '会话',
        statLogs: '原文归档占用',
        statDigested: '已提炼',
        statPending: '待提炼',
        statFreed: '已回收',
        statSkills: '技能',
        allLogs: '全部会话日志',
        storeRoot: '存储目录',
        llmReady: '模型可用',
        llmNotReady: '模型不可用',
        llmHint: '自动提炼需要可用的 provider/model。可在「设置」里指定，或留空自动挑选。',
        autoOn: '自动提炼已开启',
        autoOff: '自动提炼已关闭',
        autoOffHint: '关闭后不会有任何后台任务，只能手动勾选会话提炼。',
        progress: '进行中',
        // memory layer
        statFacts: '事实',
        topicsEmpty: '还没有主题。先提炼几个会话，再点「重新整合」。',
        factsEmpty: '还没有事实。',
          recallTitle: '检索记忆',
        recallPlaceholder: '问点什么，例如「zstd 日志怎么解」',
        recallRun: '检索',
        recallEmpty: '没有匹配的事实。',
        recallHits: '命中',
        invalidated: '已失效',
        invalidatedEmpty: '没有被取代的旧事实。',
        showInvalidated: '显示已失效',
        hideInvalidated: '收起已失效',
        strength: '强度',
        forgerFact: '忘记',
        confirmForgetFact: '确定删除这条事实？删除后不会保留历史。',
        topicFacts: '条事实',
        setExtractFacts: '提炼时抽取事实',
        setExtractFactsHint: '把每个会话的结论拆成可去重、可被取代的事实行。',
        setAutoConsolidate: '提炼后自动整合主题',
        setLive: '提炼实时会话（进行中的）',
        setLiveHint: '打开后，进行中的会话也会被提炼并归档完整原文；你刚聊完的对话同样会沉淀成记忆。每个会话花一次模型调用。',
        setLiveMax: '每次自动跑批最多提炼几个实时会话',
        setLiveSettle: '实时会话静默多少秒后算结束',
        setLiveSettleHint: '正在进行的对话不会被提炼，避免只记住半截。',
        liveEmpty: '没有进行中的会话。',
        // sessions
        selectAll: '全选待提炼',
        selectNone: '取消选择',
        selected: '已选',
        digestSelected: '提炼所选',
        digestPending: '提炼全部待处理',
        filterSessions: '筛选会话…',
        stateDigested: '已提炼',
        statePending: '待提炼',
        stateCleaned: '已清理',
        stateMissing: '目录缺失',
        statePinned: '已置顶',
        stateFailed: '失败',
        noSessions: '没有匹配的归档会话。',
        // cleanup
        cleanupTitle: '回收日志空间',
        cleanupHint: '只会清理已经有记忆的会话，且受「最小年龄」限制。',
        cleanupModeOff: '不清理',
        cleanupModeLogs: '只删日志文件',
        cleanupModeDir: '删整个会话目录',
        cleanupModeTrash: '移到回收目录',
        cleanupRun: '清理已提炼的会话',
        freed: '已回收',
        minAge: '最小年龄（天）',
        // memories / skills
        memoriesEmpty: '还没有提炼出任何记忆。',
        skillsEmpty: '还没有提炼出任何技能。',
        mirrorOk: '已发布到技能中心',
        mirrorOccupied: '同名技能已存在，未覆盖',
        mirrorFailed: '发布失败',
        // The catalogue is injected into every turn's prompt, so its size is a
        // standing cost. These strings always name the billed number, not the total.
        quotaVisible: '每轮可见',
        quotaHint: '只有这里计数的技能会进入提示词。撤下的仍留在记忆库、仍可检索、可随时恢复。',
        quotaTidy: '整理目录',
        quotaBusy: '整理中…',
        quotaTight: '目录已在预算内，没有需要撤下的条目。',
        quotaWithdrawn: '已撤下：',
        quotaHidden: '已从目录撤下（可恢复）',
        search: '搜索…',
        memorySource: '来源会话',
        // settings
        settingsTitle: '设置',
        setAuto: '自动提炼',
        setAutoHint: '定时扫描会话、归档完整原文、提炼并整理记忆。关掉即完全手动。',
        setInterval: '扫描间隔（分钟）',
        setMaxPerRun: '每轮最多提炼',
        setRetry: '重试失败的会话',
        setExtractSkills: '同时提炼技能',
        setCleanupMode: '提炼成功后',
        setMinAge: '清理最小年龄（天）',
        setModel: '提炼模型',
        modelAuto: '自动（目录里全部依次尝试）',
        modelUnavailable: '读不到模型目录，暂时只能自动挑选。',
        modelFailed: '这些 provider 没读出来：',
        acTitle: '自动提交',
        acEnable: '自动提交到这些仓库',
        acEnableHint: '默认关闭。开启后按每个仓库自己的节奏写提交；已经暂存的文件一律让位给你。',
        acDryRun: '只演示，不提交',
        acDryRunHint: '走完全部判定并给出消息与记录，但不在仓库里留下提交。',
        acLlm: '让模型润色提交信息',
        acLlmHint: '先用改动路径生成一条确定性的信息；模型可用时只改写标题，失败就保留原样。',
        acTick: '检查间隔（秒）',
        acCheck: '立即检查',
        acCommit: '立即提交',
        acWorking: '处理中…',
        acEmpty: '还没有登记仓库。',
        acReason: '上次判定',
        acLast: '上次提交',
        acChecked: '检查完成：',
        setMaxChars: '送入模型的字符上限',
        setMaxTokens: '单次输出 token 上限',
        saved: '已保存',
        // live (incremental) capture
        liveHint: '进行中的会话只读读取：只取上次提炼之后的新事件，会话日志一个字节都不会被改动。',
        liveTotal: '进行中会话',
        liveCaptured: '已提炼过',
        livePending: '有新内容',
        liveDigestOne: '提炼这条的新内容',
        liveDigestSome: '提炼最需要的一批',
        liveUpToDate: '已是最新',
        liveNothing: '没有可增量提炼的进行中会话',
        liveStarted: '已开始增量提炼',
        liveEmpty: '没有进行中的会话',
        liveReadOnly: '只读',
        liveTurns: '轮',
        liveSeq: '已提炼到',
        // self-check
        selfCheckHint: '长期使用后记忆会累积成噪声。自检会先只读统计，再由你决定是否真的精简。',
        selfCheckStale: '条陈旧待办',
        selfCheckMergeSkills: '同时合并重复技能',
        // misc
        error: '出错了',
        stop: '停止',
        empty: '—',
        confirmCleanup: '确定清理这些已提炼会话的日志？删除后无法从本地恢复。',
        // overview 3D space + one-click tidy / archive
        spaceTitle: '记忆空间视图',
        spaceHint: '以三维空间聚类展示主题、类、提炼内容与原始文档；拖动旋转、滚轮缩放。',
        spaceTip: '拖动旋转视角，滚轮缩放，点击节点查看详情。',
        spaceFiltered: '已按图例过滤部分分组；再次点击图例可恢复。',
        spaceSpinOn: '自转中',
        spaceSpinOff: '已暂停',
        spaceReset: '复位视角',
        spaceDensity: '词条数',
        spaceWords: '条',
        spaceClear: '清晰',
        spaceFaded: '淡化',
        spaceDetail: '节点详情',
        spaceFactsLayer: '事实层',
        viewMap: '三维地图',
        viewTimeline: '时间轴',
        viewWall: '主题卡片',
        timelineTitle: '事实时间轴',
        timelineDays: '天',
        timelineHours: '小时',
        timelineFacts: '条事实',
        timelineAll: '全部',
        timelineTip: '点击任一根柱子查看该时段的事实。',
        timelineJump: '在记忆中心查看',
        wallTitle: '主题卡片墙',
        wallTopics: '个主题',
        wallEmpty: '还没有主题；先提炼几个会话。',
        organize: '一键整理',
        organizing: '整理中…',
        organizeDone: '整理完成，退休',
        confirmOrganize: '确定执行整理？会重建主题、合并技能，并按保留期清理已失效事实。',
        archiveIdle: '归档久未打开',
        archiveIdleDays: '未打开天数',
        archiveSelected: '归档所选原文',
        archiving: '归档中…',
        archiveDone: '已归档原文',
        confirmArchive: '确定归档所选会话的完整原文？原文会写入长期归档以便随时调取。',
      },
      en: {
        entry: 'Working memory',
        title: 'Working memory',
        subtitle: 'Keep the full transcript of every session long-term and distill conclusions into memories, a fact ledger and reusable skills; retrieval goes from coarse to fine.',
        loading: 'Loading…',
        reload: 'Reload',
        tabOverview: 'Overview',
        tabSessions: 'Sessions',
        tabMemories: 'Memories',
        tabMemory: 'Memory',
        tabMaintain: 'Maintenance',
        tabTopics: 'Topics',
        tabFacts: 'Facts',
        tabSkills: 'Skills',
        tabLive: 'Live',
        tabRules: 'Rules',
        rulesHint: 'Rules constrain the context: hard constraints (must / must_not) are always injected and never trimmed by the budget. A rule being active does not authorise execution.',
        rulesEmpty: 'No rules yet. Rules come from distillation, or are added through the working_memory tool\'s rules action.',
        ruleReload: 'Reload',
        ruleWorking: 'Working…',
        ruleDone: 'Rules updated',
        ruleStatActive: 'Active',
        ruleStatCandidate: 'Pending',
        ruleStatConflicts: 'Conflicts',
        ruleConflictTitle: 'Rule conflict',
        ruleConflictOpen: 'Undecided',
        ruleConflictDecided: 'Decided',
        ruleSideA: 'A',
        ruleSideB: 'B',
        ruleConflictNote: 'An adjudication never deletes a rule — both sides and their versions are kept. It only decides which one this context carries.',
        ruleApprove: 'Approve',
        ruleWithdraw: 'Disable',
        ruleTypePreference: 'Preference',
        ruleTypeBoundary: 'Boundary',
        ruleTypeWorkflow: 'Workflow',
        ruleTypePrinciple: 'Principle',
        ruleStatusActive: 'Active',
        ruleStatusCandidate: 'Pending',
        ruleStatusDisabled: 'Disabled',
        ruleStrengthMust: 'Must',
        ruleStrengthMustNot: 'Must not',
        ruleStrengthPrefer: 'Prefer',
        ruleStrengthSuggest: 'Suggest',
        ruleResolveA: 'Prefer A',
        ruleResolveB: 'Prefer B',
        ruleResolveBoth: 'Keep both',
        ruleResolveNone: 'Disable both',
        tabSettings: 'Settings',
        // overview 3D space + one-click tidy / archive
        spaceTitle: 'Memory space',
        spaceHint: 'A 3D cluster view of topics, categories, refined content and original documents. Drag to rotate, wheel to zoom.',
        spaceTip: 'Drag to rotate, wheel to zoom, click a node for details.',
        spaceFiltered: 'Some groups are hidden — click the legend again to restore.',
        spaceSpinOn: 'Spinning',
        spaceSpinOff: 'Paused',
        spaceReset: 'Reset view',
        spaceDensity: 'Words',
        spaceWords: 'shown',
        spaceClear: 'clear',
        spaceFaded: 'faded',
        spaceDetail: 'Node detail',
        spaceFactsLayer: 'Facts',
        viewMap: '3D map',
        viewTimeline: 'Timeline',
        viewWall: 'Topics',
        timelineTitle: 'Facts over time',
        timelineDays: 'day(s)',
        timelineHours: 'hour(s)',
        timelineFacts: 'facts',
        timelineAll: 'All',
        timelineTip: 'Click a bar to see the facts in that bucket.',
        timelineJump: 'Open in memory centre',
        wallTitle: 'Topic wall',
        wallTopics: 'topics',
        wallEmpty: 'No topics yet — digest a few sessions first.',
        organize: 'Tidy up',
        organizing: 'Tidying…',
        organizeDone: 'Tidied, retired',
        confirmOrganize: 'Tidy now? It rebuilds topics, merges skills and clears stale facts by retention.',
        archiveIdle: 'Archive idle',
        archiveIdleDays: 'Days idle',
        archiveSelected: 'Archive selected',
        archiving: 'Archiving…',
        archiveDone: 'Archived',
        confirmArchive: 'Archive the full transcripts of the selected sessions? They are stored for long-term recall.',
        statArchived: 'Sessions',
        statLogs: 'Archive size',
        statDigested: 'Digested',
        statPending: 'Pending',
        statFreed: 'Reclaimed',
        statSkills: 'Skills',
        allLogs: 'All session logs',
        storeRoot: 'Store folder',
        llmReady: 'Model ready',
        llmNotReady: 'Model unavailable',
        llmHint: 'Automatic digesting needs a usable provider/model. Pin one in Settings, or leave it blank to auto-pick.',
        autoOn: 'Auto digest is on',
        autoOff: 'Auto digest is off',
        autoOffHint: 'Nothing runs in the background. Only sessions you tick are digested.',
        progress: 'Running',
        // memory layer
        statFacts: 'Facts',
        topicsEmpty: 'No topics yet. Digest a few sessions, then press "Re-consolidate".',
        factsEmpty: 'No facts yet.',
          recallTitle: 'Search memory',
        recallPlaceholder: 'e.g. how do we decode the zstd logs',
        recallRun: 'Search',
        recallEmpty: 'No matching fact.',
        recallHits: 'hits',
        invalidated: 'Invalidated',
        invalidatedEmpty: 'No superseded facts.',
        showInvalidated: 'Show invalidated',
        hideInvalidated: 'Hide invalidated',
        strength: 'strength',
        forgerFact: 'Forget',
        confirmForgetFact: 'Delete this fact? Its history will not be kept.',
        topicFacts: 'facts',
        setExtractFacts: 'Extract facts when digesting',
        setExtractFactsHint: 'Split each session\'s conclusions into fact rows that can be deduplicated and superseded.',
        setAutoConsolidate: 'Consolidate topics after digesting',
        setLive: 'Distil live (in-progress) sessions',
        setLiveHint: 'Switch this on and sessions that are still in progress also get distilled and their full transcripts archived; the conversation you just finished reaches memory too. Costs one model call per session.',
        setLiveMax: 'Live sessions per automatic pass',
        setLiveSettle: 'Seconds a live session must be quiet before it counts as finished',
        setLiveSettleHint: 'A conversation still in progress is never digested, so half of it cannot be remembered.',
        liveEmpty: 'No in-progress sessions.',
        selectAll: 'Select pending',
        selectNone: 'Clear',
        selected: 'selected',
        digestSelected: 'Digest selected',
        digestPending: 'Digest all pending',
        filterSessions: 'Filter sessions…',
        stateDigested: 'Digested',
        statePending: 'Pending',
        stateCleaned: 'Cleaned',
        stateMissing: 'Missing dir',
        statePinned: 'Pinned',
        stateFailed: 'Failed',
        noSessions: 'No session matches.',
        cleanupTitle: 'Reclaim log space',
        cleanupHint: 'Only sessions that already have a memory are cleaned, and only past the minimum age.',
        cleanupModeOff: 'Do not clean',
        cleanupModeLogs: 'Delete log files',
        cleanupModeDir: 'Delete session folder',
        cleanupModeTrash: 'Move to trash',
        cleanupRun: 'Clean digested sessions',
        freed: 'Reclaimed',
        minAge: 'Minimum age (days)',
        memoriesEmpty: 'No memories distilled yet.',
        skillsEmpty: 'No skills distilled yet.',
        mirrorOk: 'Published to skills center',
        mirrorOccupied: 'Name taken, not overwritten',
        mirrorFailed: 'Publish failed',
        quotaVisible: 'In every prompt',
        quotaHint: 'Only the skills counted here reach the prompt. Withdrawn ones stay in the store, stay searchable, and can be put back.',
        quotaTidy: 'Tidy catalogue',
        quotaBusy: 'Tidying…',
        quotaTight: 'The catalogue is already inside its budget; nothing to withdraw.',
        quotaWithdrawn: 'Withdrawn:',
        quotaHidden: 'Withdrawn from catalogue (restorable)',
        search: 'Search…',
        memorySource: 'Source session',
        settingsTitle: 'Settings',
        setAuto: 'Auto digest',
        setAutoHint: 'Scan sessions on a timer, archive full transcripts and distil them. Off means fully manual.',
        setInterval: 'Scan interval (min)',
        setMaxPerRun: 'Max per pass',
        setRetry: 'Retry failed sessions',
        setExtractSkills: 'Extract skills too',
        setCleanupMode: 'After a digest',
        setMinAge: 'Cleanup minimum age (days)',
        setModel: 'Distill model',
        modelAuto: 'Auto (try the whole catalogue in order)',
        modelUnavailable: 'Model catalogue unreadable; only automatic picking is available.',
        modelFailed: 'These providers could not be read:',
        acTitle: 'Auto-commit',
        acEnable: 'Commit to these repositories on a timer',
        acEnableHint: 'Off by default. When on, each repository gets commits on its own cadence; anything you have staged is left alone.',
        acDryRun: 'Rehearse, do not commit',
        acDryRunHint: 'Runs every gate and shows the message and the record, but leaves no commit behind.',
        acLlm: 'Let a model polish the message',
        acLlmHint: 'A deterministic message comes first; a model may only rewrite the subject, and a failure keeps the original.',
        acTick: 'Check every (seconds)',
        acCheck: 'Check now',
        acCommit: 'Commit now',
        acWorking: 'Working…',
        acEmpty: 'No repository registered yet.',
        acReason: 'Last decision',
        acLast: 'Last commit',
        acChecked: 'Check finished:',
        setMaxChars: 'Transcript chars to model',
        setMaxTokens: 'Output token ceiling',
        saved: 'Saved',
        // live (incremental) capture
        liveHint: 'Read-only: only events newer than the last pass are taken, and the session log is never modified.',
        liveTotal: 'Live sessions',
        liveCaptured: 'Already captured',
        livePending: 'Has new content',
        liveDigestOne: "Take this one's new part",
        liveDigestSome: 'Take the most-needed batch',
        liveUpToDate: 'Up to date',
        liveNothing: 'No running session has new content to take',
        liveStarted: 'Incremental digest started',
        liveEmpty: 'No running sessions',
        liveReadOnly: 'read-only',
        liveTurns: 'turns',
        liveSeq: 'Captured to',
        // self-check
        selfCheckHint: 'Memory accumulates into noise over long use. The self-check measures first, read-only; you decide whether to compact.',
        selfCheckStale: 'stale open items',
        selfCheckMergeSkills: 'Also merge duplicate skills',
        error: 'Something went wrong',
        stop: 'Stop',
        empty: '—',
        confirmCleanup: 'Reclaim the logs of these digested sessions? Deleted logs cannot be restored locally.',
      },
    };

    /**
     * Resolve the active UI language.
     *
     * The locale service writes `<html lang>` *after* client plugins load, so a
     * single read at factory time yields '' — and '' does not start with 'zh',
     * which silently fell through to English and stayed there for the whole
     * session. Read it per access instead.
     *
     * An unknown language resolves to Chinese: this plugin's copy is authored in
     * Chinese first, and a Chinese user staring at an English panel is the
     * failure worth defaulting away from.
     */
    function activeLanguage() {
      try {
        const docLang = document.documentElement.lang;
        if (typeof docLang === 'string' && docLang.trim() !== '') return docLang.trim().toLowerCase();
      } catch { /* no document yet */ }
      try {
        const list = globalThis.navigator?.languages;
        const nav = (Array.isArray(list) && list.length > 0 ? list[0] : globalThis.navigator?.language) || '';
        if (String(nav).trim() !== '') return String(nav).trim().toLowerCase();
      } catch { /* no navigator */ }
      return 'zh';
    }

    function pickCopy() {
      return activeLanguage().startsWith('zh') ? COPY.zh : COPY.en;
    }

    /**
     * Live copy handle.
     *
     * A Proxy, so every `t.foo` resolves against the language that is active
     * *now*: the sidebar label is invoked by the host long after load, and
     * switching language in Settings must not require a page reload.
     */
    const t = new Proxy({}, {
      get(_target, key) {
        if (typeof key === 'symbol') return undefined;
        return pickCopy()[key];
      },
      has(_target, key) { return typeof key === 'string' && key in pickCopy(); },
    });

    // ── styles ─────────────────────────────────────────────────────────────
    const viewCssConst = "\n    .ad-views { display: flex; flex-direction: column; gap: 10px; }\n    .ad-timeline { display: flex; flex-direction: column; gap: 10px; }\n    .ad-timeline-plot { display: flex; align-items: flex-end; gap: 3px; height: 190px; padding: 8px 4px 0; overflow-x: auto; }\n    .ad-timeline-bar { flex: 1 1 0; min-width: 16px; height: 100%; display: flex; flex-direction: column; justify-content: flex-end; align-items: center; gap: 3px; border: none; background: transparent; cursor: pointer; padding: 0; }\n    .ad-timeline-fill { width: 100%; min-height: 2px; display: flex; flex-direction: column; justify-content: flex-end; border-radius: 3px 3px 0 0; overflow: hidden; opacity: 0.85; }\n    .ad-timeline-bar:hover .ad-timeline-fill { opacity: 1; }\n    .ad-timeline-bar-on .ad-timeline-fill { opacity: 1; outline: 1px solid rgba(255,255,255,0.55); }\n    .ad-timeline-seg { width: 100%; display: block; }\n    .ad-timeline-tick { font-size: 10px; color: #6f7a90; white-space: nowrap; }\n    .ad-timeline-n { font-size: 10px; color: #8b93a7; }\n    .ad-timeline-bar-on .ad-timeline-n { color: #dfe6ff; }\n    .ad-timeline-legend { display: flex; flex-wrap: wrap; gap: 10px; }\n    .ad-timeline-detail { border: 1px solid #232c3e; border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; max-height: 320px; overflow: auto; }\n    .ad-wall { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px; }\n    .ad-wall-card { border: 1px solid #232c3e; border-radius: 10px; padding: 8px 10px; display: flex; flex-direction: column; gap: 6px; background: rgba(16,21,34,0.6); }\n    .ad-wall-card-on { border-color: #3f4b66; background: rgba(22,29,46,0.95); grid-column: 1 / -1; }\n    .ad-wall-head { display: flex; align-items: flex-start; gap: 8px; border: none; background: transparent; cursor: pointer; text-align: left; padding: 0; }\n    .ad-wall-n { flex: 0 0 auto; font-size: 12px; font-weight: 700; color: #7fd1b9; min-width: 22px; }\n    .ad-wall-title { flex: 1 1 auto; font-size: 12.5px; color: #dfe6ff; line-height: 1.4; }\n    .ad-wall-bar { display: flex; height: 4px; border-radius: 2px; overflow: hidden; opacity: 0.8; }\n    .ad-wall-seg { display: block; }\n    .ad-wall-facts { display: flex; flex-direction: column; gap: 5px; margin-top: 4px; max-height: 300px; overflow: auto; }\n    .ad-wall-fact { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; font-size: 12px; color: #b9c2d4; }\n    .ad-wall-fact-text { flex: 1 1 260px; }";
    const spaceCssConst = "\n    .ad-space { display: flex; flex-direction: column; gap: 8px; position: relative; }\n    .ad-space-canvas {\n      width: 100%; max-width: 620px; aspect-ratio: 1 / 1; margin: 0 auto; display: block; border-radius: 10px;\n      background: #0e1320; cursor: grab; touch-action: none;\n    }\n    .ad-space-canvas:active { cursor: grabbing; }\n    .ad-space-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }\n    .ad-space-tool {\n      font-size: 12px; padding: 3px 10px; border-radius: 999px; cursor: pointer;\n      border: 1px solid #2b3448; background: transparent; color: #8b93a7;\n    }\n    .ad-space-tool:hover { border-color: #3f4b66; color: #c8d2e6; }\n    .ad-space-tool-on { border-color: #4f7d6d; color: #7fd1b9; }\n    .ad-space-range { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #8b93a7; }\n    .ad-space-range input { width: 96px; accent-color: #7fd1b9; }\n    .ad-space-count { font-size: 11px; color: #6f7a90; min-width: 34px; }\n    .ad-space-legend { display: flex; flex-wrap: wrap; gap: 8px; }\n    .ad-space-legend-item {\n      display: inline-flex; align-items: center; gap: 6px; font-size: 12px;\n      color: #8b93a7; padding: 2px 8px; border-radius: 999px;\n      border: 1px solid transparent; background: transparent; cursor: pointer;\n    }\n    .ad-space-legend-item:hover { border-color: #2b3448; color: #c8d2e6; }\n    .ad-space-legend-off { opacity: 0.38; text-decoration: line-through; }\n    .ad-space-dot { width: 10px; height: 10px; border-radius: 50%; display: inline-block; flex: 0 0 auto; }\n    .ad-space-detail {\n      border: 1px solid #232c3e; border-radius: 10px; padding: 10px 12px;\n      background: rgba(16,21,34,0.9); display: flex; flex-direction: column; gap: 6px;\n    }\n    .ad-space-detail-head { display: flex; align-items: center; gap: 8px; font-size: 13px; color: #dfe6ff; }\n    .ad-space-detail-head strong { flex: 1 1 auto; font-weight: 600; }\n    .ad-space-detail-x {\n      border: none; background: transparent; color: #7c869a;\n      font-size: 16px; line-height: 1; cursor: pointer; padding: 0 2px;\n    }\n    .ad-space-detail-x:hover { color: #dfe6ff; }\n    .ad-space-detail-body { font-size: 12px; color: #9aa4ba; line-height: 1.55; }\n";

    const foldCssConst = `
.ad-seg { display: flex; gap: 6px; margin: 4px 0 10px; }
.ad-seg-item { flex: 0 0 auto; border: 1px solid var(--dsh-border, #2a2f3a); background: transparent; color: inherit; padding: 4px 10px; border-radius: 6px; font-size: 12px; cursor: pointer; opacity: 0.72; }
.ad-seg-item:hover { opacity: 1; }
.ad-seg-on { background: var(--dsh-accent, #3b6ef0); border-color: var(--dsh-accent, #3b6ef0); color: #fff; opacity: 1; }
.ad-fold { border-top: 1px solid var(--dsh-border, #2a2f3a); margin-top: 12px; padding-top: 8px; }
.ad-fold-head { cursor: pointer; font-weight: 600; font-size: 12px; opacity: 0.82; }
.ad-fold-head:hover { opacity: 1; }
.ad-fold-body { padding: 8px 0 0 4px; }
`;
    const ruleCssConst = `
    .ad-rule-conflicts { display: flex; flex-direction: column; gap: 10px; }
    .ad-rule-conflict {
      border: 1px solid #5a4a2a; border-radius: 10px; padding: 10px 12px;
      background: rgba(40,32,16,0.55); display: flex; flex-direction: column; gap: 8px;
    }
    .ad-rule-conflict-head { display: flex; align-items: center; gap: 10px; font-size: 13px; color: #ecd9a6; }
    .ad-rule-conflict-head .ad-hint { margin: 0; }
    .ad-rule-conflict-pair { display: flex; flex-wrap: wrap; gap: 8px; }
    .ad-rule-side {
      flex: 1 1 220px; display: flex; gap: 8px; align-items: flex-start;
      font-size: 12px; color: #c8d2e6; background: rgba(0,0,0,0.22);
      border-radius: 8px; padding: 6px 8px;
    }
    .ad-rule-side-tag {
      flex: 0 0 auto; font-weight: 600; color: #9fb4e0;
      border: 1px solid #2b3448; border-radius: 4px; padding: 0 5px;
    }
    .ad-rule-list { display: flex; flex-direction: column; gap: 8px; }
    .ad-rule-row {
      border: 1px solid #232c3e; border-radius: 10px; padding: 9px 12px;
      background: rgba(16,21,34,0.72); display: flex; flex-direction: column; gap: 6px;
    }
    .ad-rule-row-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 13px; }
    .ad-rule-pill {
      font-size: 11px; padding: 1px 7px; border-radius: 999px;
      border: 1px solid #2b3448; color: #8b93a7;
    }
    .ad-rule-pill-active { border-color: #3f6b5b; color: #7fd1b9; }
    .ad-rule-pill-candidate { border-color: #5a4a2a; color: #ecd9a6; }
    .ad-rule-pill-disabled { border-color: #40364a; color: #9c8db0; }
    .ad-rule-type { font-size: 11px; color: #8ea2c8; }
    .ad-rule-strength { font-size: 11px; color: #b8a179; }
    .ad-rule-text { flex: 1 1 240px; color: #dfe6ff; line-height: 1.5; }
    .ad-btn-sm { padding: 3px 10px; font-size: 12px; }
`;

    const CSS = `
.ad-view{height:100%;min-height:0;display:flex;flex-direction:column;overflow:auto;padding:18px 22px;gap:14px;box-sizing:border-box}
.ad-head{display:flex;flex-direction:column;gap:4px}
.ad-title-row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.ad-title{font-size:18px;font-weight:650;color:var(--dsw-alias-label-primary,#eee)}
.ad-sub{font-size:12.5px;line-height:19px;color:var(--dsw-alias-label-tertiary,#a0a0a0)}
.ad-tabs{display:flex;gap:4px;flex-wrap:wrap;border-bottom:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);padding-bottom:8px}
.ad-tab{cursor:pointer;border:none;background:none;color:var(--dsw-alias-label-tertiary,#a0a0a0);font-size:12.5px;padding:5px 11px;border-radius:7px;font-family:inherit}
.ad-tab:hover{color:var(--dsw-alias-label-primary,#eee)}
.ad-tab-on{background:rgba(79,140,255,.16);color:#6fa4ff;font-weight:600}
.ad-card{border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);border-radius:10px;padding:13px 15px;background:var(--dsw-alias-bg-l1,#1c1c1c);display:flex;flex-direction:column;gap:11px}
.ad-card-title{font-size:13.5px;font-weight:600;color:var(--dsw-alias-label-primary,#eee)}
.ad-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.ad-btn{flex:none;cursor:pointer;border-radius:7px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);background:var(--dsw-alias-interactive-bg-hover,#2a2a2a);color:var(--dsw-alias-label-primary,#eee);font-size:12.5px;padding:6px 12px;font-family:inherit;white-space:nowrap}
.ad-btn:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary,#4f8cff);color:var(--dsw-alias-brand-primary,#4f8cff)}
.ad-btn:disabled{opacity:.55;cursor:not-allowed}
.ad-btn-primary{border-color:rgba(79,140,255,.5);background:rgba(79,140,255,.16);color:#6fa4ff;font-weight:600}
.ad-btn-ghost{background:none}
.ad-btn-danger{color:#f08080;border-color:rgba(224,92,92,.35)}
.ad-input{flex:1 1 200px;min-width:0;background:var(--dsw-alias-bg-l2,#141414);color:var(--dsw-alias-label-primary,#eee);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);border-radius:7px;padding:7px 9px;font-size:12.5px;font-family:inherit;outline:none}
.ad-input:focus{border-color:var(--dsw-alias-brand-primary,#4f8cff)}
.ad-input-num{flex:0 0 88px;min-width:88px}
.ad-select{flex:none;background:var(--dsw-alias-bg-l2,#141414);color:var(--dsw-alias-label-primary,#eee);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);border-radius:7px;padding:6px 8px;font-size:12.5px;font-family:inherit}
.ad-hint{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary,#a0a0a0)}
.ad-msg{font-size:12px;padding:7px 10px;border-radius:7px;line-height:17px;word-break:break-word}
.ad-msg-err{background:rgba(224,92,92,.12);color:#f08080;border:0.5px solid rgba(224,92,92,.35)}
.ad-msg-ok{background:rgba(70,170,110,.12);color:#5fc08a;border:0.5px solid rgba(70,170,110,.35)}
.ad-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(92px,1fr));gap:9px}
.ad-stat{display:flex;flex-direction:column;gap:1px;padding:9px 11px;border-radius:8px;background:var(--dsw-alias-bg-l2,#141414);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a)}
.ad-stat-num{font-size:16px;font-weight:650;color:var(--dsw-alias-label-primary,#eee);font-variant-numeric:tabular-nums}
.ad-stat-label{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#a0a0a0)}
.ad-subcard{margin-top:12px;padding:11px 12px;border-radius:9px;background:var(--dsw-alias-bg-l2,#141414);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);display:flex;flex-direction:column;gap:9px}
.ad-subcard-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#eee)}
.ad-check-row{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--dsw-alias-label-secondary,#c8c8c8);cursor:pointer;padding:5px 0}
.ad-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:10px 0}
.ad-kv{display:grid;grid-template-columns:auto 1fr;gap:5px 12px;font-size:11.5px;align-items:baseline}
.ad-kv-k{color:var(--dsw-alias-label-tertiary,#a0a0a0);white-space:nowrap}
.ad-kv-v{color:var(--dsw-alias-label-primary,#eee);min-width:0;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px}
.ad-switch{display:flex;align-items:center;gap:9px;padding:7px 0}.ad-switch-label{font-size:12.5px;color:var(--dsw-alias-label-primary,#eee);flex:1 1 auto}
.ad-track{flex:none;width:38px;height:21px;border-radius:11px;background:var(--dsw-alias-bg-l2,#141414);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);cursor:pointer;position:relative;transition:background .15s}
.ad-track-on{background:rgba(79,140,255,.55);border-color:rgba(79,140,255,.8)}
.ad-knob{position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;background:#eee;transition:transform .15s}
.ad-knob-on{transform:translateX(17px)}
.ad-session{display:flex;align-items:flex-start;gap:9px;padding:8px 0;border-top:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);flex-wrap:wrap}
.ad-session:first-of-type{border-top:0}
.ad-check{margin-top:3px;flex:none;accent-color:#4f8cff;width:14px;height:14px;cursor:pointer}
.ad-session-main{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 220px}
.ad-session-id{font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--dsw-alias-label-primary,#eee);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ad-session-facts{display:flex;align-items:center;gap:9px;flex-wrap:wrap;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#a0a0a0)}
.ad-tag{font-size:10px;padding:1px 6px;border-radius:4px;border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);color:var(--dsw-alias-label-secondary,#b9b9b9)}
.ad-tag-ok{background:rgba(70,170,110,.13);color:#5fc08a;border-color:rgba(70,170,110,.4)}
.ad-tag-warn{background:rgba(230,180,80,.13);color:#e0b45a;border-color:rgba(230,180,80,.4)}
.ad-tag-err{background:rgba(224,92,92,.13);color:#f08080;border-color:rgba(224,92,92,.4)}
.ad-tag-mute{opacity:.7}
.ad-progress{height:5px;border-radius:3px;background:var(--dsw-alias-bg-l2,#141414);overflow:hidden}
.ad-progress-fill{height:100%;background:#4f8cff;transition:width .2s}
.ad-item{display:flex;flex-direction:column;gap:4px;padding:9px 0;border-top:0.5px solid var(--dsw-alias-border-l1,#3a3a3a)}
.ad-item:first-of-type{border-top:0}
.ad-item-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary,#eee);cursor:pointer}
.ad-item-title:hover{color:#6fa4ff;text-decoration:underline}
.ad-item-body{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-secondary,#b9b9b9);white-space:pre-wrap;word-break:break-word}
.ad-pre{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-l2,#141414);border:0.5px solid var(--dsw-alias-border-l1,#3a3a3a);border-radius:7px;padding:9px;max-height:340px;overflow:auto;color:var(--dsw-alias-label-secondary,#b9b9b9)}
`;

    // ── api helpers ────────────────────────────────────────────────────────
    /**
     * @param {string} path
     */
    async function fetchView(path) {
      const response = await fetch(path, { method: 'GET', headers: { accept: 'application/json' } });
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
        throw new Error(message);
      }
      if (payload && payload.ok === false) throw new Error(payload.error ?? payload.message ?? t.error);
      return payload;
    }

    async function postJson(path, body) {
      const response = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...MARKER },
        body: JSON.stringify(body ?? {}),
      });
      let payload;
      try {
        payload = await response.json();
      } catch {
        payload = undefined;
      }
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string' ? payload.error : `HTTP ${response.status}`;
        throw new Error(message);
      }
      if (payload && payload.ok === false) throw new Error(payload.error ?? payload.message ?? t.error);
      return payload;
    }

    function withParams(path, params) {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(params ?? {})) {
        if (value === undefined || value === null || value === '') continue;
        search.set(key, String(value));
      }
      const qs = search.toString();
      return qs === '' ? path : `${path}?${qs}`;
    }

    function formatBytes(bytes) {
      const number = Number(bytes) || 0;
      if (number < 1024) return `${number} B`;
      if (number < 1024 * 1024) return `${(number / 1024).toFixed(1)} KB`;
      if (number < 1024 * 1024 * 1024) return `${(number / 1048576).toFixed(1)} MB`;
      return `${(number / 1073741824).toFixed(2)} GB`;
    }

    function formatCount(value) {
      const number = Number(value) || 0;
      if (number < 1000) return String(number);
      if (number < 1_000_000) return `${(number / 1000).toFixed(1)}k`;
      return `${(number / 1_000_000).toFixed(1)}M`;
    }

    function relativeDate(value) {
      if (typeof value !== 'string' || value === '') return '';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      const days = Math.floor((Date.now() - date.getTime()) / 86_400_000);
      if (days <= 0) return 'today';
      if (days === 1) return '1d';
      if (days < 30) return `${days}d`;
      if (days < 365) return `${Math.floor(days / 30)}mo`;
      return `${Math.floor(days / 365)}y`;
    }

    function shortId(sessionId) {
      const raw = String(sessionId ?? '');
      return raw.replace(/^session-/, '').slice(0, 8);
    }

    // ── icons ──────────────────────────────────────────────────────────────
    function PanelIcon({ size }) {
      const edge = typeof size === 'number' ? size : 16;
      return h('svg', {
        'data-dsh-panel-entry': PANEL_ID,
        viewBox: '0 0 16 16', width: edge, height: edge,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.3,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        // Archive box with a folded corner — "things put away".
        h('path', { d: 'M2 3.2h12v3H2z' }),
        h('path', { d: 'M3 6.2v6.6h10V6.2' }),
        h('path', { d: 'M6.3 9h3.4' }),
      );
    }

    // ── small pieces ───────────────────────────────────────────────────────
    function Stat({ label, value }) {
      return h('div', { className: 'ad-stat' },
        h('div', { className: 'ad-stat-num' }, value),
        h('div', { className: 'ad-stat-label' }, label),
      );
    }

    function Switch({ checked, onChange, label, hint }) {
      return h('div', null,
        h('div', { className: 'ad-switch' },
          h('div', { className: 'ad-switch-label' }, label),
          h('div', {
            className: `ad-track${checked ? ' ad-track-on' : ''}`,
            role: 'switch',
            tabIndex: 0,
            'aria-checked': checked,
            onClick: () => onChange(!checked),
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onChange(!checked);
              }
            },
          }, h('div', { className: `ad-knob${checked ? ' ad-knob-on' : ''}` })),
        ),
        hint ? h('div', { className: 'ad-hint' }, hint) : null,
      );
    }

    function SessionRow({ session, checked, onToggle }) {
      const state = session.cleanedAt
        ? { cls: 'ad-tag ad-tag-mute', text: t.stateCleaned }
        : session.digestedAt
          ? { cls: 'ad-tag ad-tag-ok', text: t.stateDigested }
          : session.failed
            ? { cls: 'ad-tag ad-tag-err', text: t.stateFailed }
            : !session.present
              ? { cls: 'ad-tag ad-tag-err', text: t.stateMissing }
              : session.pinned
                ? { cls: 'ad-tag ad-tag-warn', text: t.statePinned }
                : { cls: 'ad-tag ad-tag-warn', text: t.statePending };
      const selectable = session.present && !session.pinned && !session.cleanedAt;
      return h('div', { className: 'ad-session' },
        h('input', {
          type: 'checkbox',
          className: 'ad-check',
          checked: checked === true,
          disabled: !selectable,
          onChange: () => onToggle(session.sessionId),
          'aria-label': session.sessionId,
        }),
        h('div', { className: 'ad-session-main' },
          h('div', { className: 'ad-session-id', title: session.sessionId },
            session.digestTitle ? `${session.digestTitle}` : shortId(session.sessionId)),
          h('div', { className: 'ad-session-facts' },
            h('span', { className: state.cls }, state.text),
            h('span', null, formatBytes(session.bytes)),
            session.workspaceSlug ? h('span', null, session.workspaceSlug.replace(/^--|--$/g, '').slice(0, 40)) : null,
            session.mtimeMs ? h('span', null, relativeDate(new Date(session.mtimeMs).toISOString())) : null,
            session.freedBytes ? h('span', null, `${t.freed} ${formatBytes(session.freedBytes)}`) : null,
            session.failed ? h('span', { className: 'ad-tag ad-tag-err', title: String(session.failed.message ?? '') }, String(session.failed.code ?? 'error')) : null,
          ),
        ),
      );
    }


    // ── memory views: geometry and data shaping ──────────────────────────────
    //
    // These are pure functions, exported on the module so tests can call them.
    // That is not decoration: the previous renderer could not be exercised at all
    // — `mini-react` never assigns `ref`, so `canvasRef.current` stays null and
    // `draw()` returned on its first line — which is how it shipped drawing six
    // hundred labels on top of each other.

    /**
     * Perspective distance shared by the projection and the fit-to-canvas zoom.
     *
     * These have to be the *same* number. The previous renderer derived its zoom
     * from the scene radius (getting `zoom = 6`) while dividing by a fixed `400`,
     * so the effective scale was `2.4 x 6 / 400 = 0.036` and 613 nodes collapsed
     * into `13.9 x 7.4` pixels. One constant keeps the two in the same units.
     */
    /**
     * Zoom that fits every scene point inside the canvas from any camera pose.
     *
     * The extent has to be measured *projected*, not from the scene radius:
     * perspective divides by depth, so how much of the canvas the cloud covers
     * depends on where the camera is. Fitting on the radius left 2 of 816 nodes
     * off-canvas at some angles (yaw 2.2, pitch -1.2). Sweeping the poses and
     * taking the worst projected box fixes it for every angle — measured
     * `worst = 0` off-canvas over 840 poses, at a slightly tighter zoom.
     *
     * Pure and exported so the test exercises this arithmetic rather than a copy.
     */
    function fitZoomFor(nodes, width, height) {
      if (!Array.isArray(nodes) || nodes.length === 0 || !(width > 0) || !(height > 0)) return 1;
      let boxW = 1;
      let boxH = 1;
      for (let step = 0; step < 12; step += 1) {
        const yaw = (step * Math.PI) / 6;
        const cosY = Math.cos(yaw);
        const sinY = Math.sin(yaw);
        for (let pitch = -1.2; pitch <= 1.21; pitch += 0.3) {
          const cosP = Math.cos(pitch);
          const sinP = Math.sin(pitch);
          let x0 = Infinity; let x1 = -Infinity; let y0 = Infinity; let y1 = -Infinity;
          for (const node of nodes) {
            const X = (node.x ?? 0) * cosY - (node.z ?? 0) * sinY;
            const Z = (node.x ?? 0) * sinY + (node.z ?? 0) * cosY;
            const Y = (node.y ?? 0) * cosP - Z * sinP;
            const Z2 = (node.y ?? 0) * sinP + Z * cosP;
            const persp = SPACE_CAMERA / Math.max(60, SPACE_CAMERA + Z2);
            const px = X * persp;
            const py = Y * persp;
            if (px < x0) x0 = px;
            if (px > x1) x1 = px;
            if (py < y0) y0 = py;
            if (py > y1) y1 = py;
          }
          boxW = Math.max(boxW, x1 - x0);
          boxH = Math.max(boxH, y1 - y0);
        }
      }
      // 86% of the canvas leaves room for the label around its point.
      const fit = Math.min((width * 0.86) / boxW, (height * 0.86) / boxH);
      return Math.max(0.2, Math.min(6, fit));
    }
    /**
     * Most labels the ghost layer will paint at once.
     *
     * On the live store 224 of 253 labels lose the overlap contest. Drawing all
     * of them at any alpha covers 127% of the canvas — a fog that is worse than
     * the disappearances it replaced. Measured ink by ghost count: 10 -> 9%,
     * 20 -> 17%, 40 -> 29%, 60 -> 40%, 100 -> 61%. 40 reads as depth rather than
     * noise, and the counter reports the rest so nothing is silently lost.
     */
    const GHOST_MAX = 40;

    const SPACE_CAMERA = 420;

    /**
     * Widest a label may be in the 3D map, in px.
     *
     * The map is a cluster overview, not a transcript. Suppression already
     * guarantees no two labels overlap, so a cap does not fix overlap — it buys
     * *more labels*: a wider box evicts more neighbours. Measured on the live
     * store (250 structure nodes, fitted zoom 1.63 and again at 1.55 after more
     * facts landed), the visible topics go 13 (no cap) -> 16 (160px) ->
     * 18 (125px) -> 19 (120px) -> 21 (90px), while the median *visible* topic
     * label drops from 8 to 7 to 6 to 5 characters. 120px is where the count
     * still climbs without the text collapsing: 140px shows the same 7
     * characters but two fewer topics, and by 70px the median label is 4
     * characters, i.e. mostly ellipsis. The full name stays one click away in
     * the detail card, and the topic wall lists every one in full.
     */
    const MAP_LABEL_MAX = 120;
    /** Where a scene point lands on screen, for one camera pose. */
    function projectPoint(point, cam) {
      const cosY = Math.cos(cam.yaw);
      const sinY = Math.sin(cam.yaw);
      const cosP = Math.cos(cam.pitch);
      const sinP = Math.sin(cam.pitch);
      const X = point.x * cosY - point.z * sinY;
      const Z = point.x * sinY + point.z * cosY;
      const Y = point.y * cosP - Z * sinP;
      const Z2 = point.y * sinP + Z * cosP;
      // Never let a point cross the camera plane and flip sign.
      const depth = Math.max(60, cam.distance + Z2);
      const scale = (cam.distance / depth) * cam.zoom;
      return {
        x: cam.width / 2 + (X - (cam.centerX ?? 0)) * scale,
        y: cam.height / 2 - (Y - (cam.centerY ?? 0)) * scale,
        depth,
        scale,
      };
    }

    /**
     * Split the boxes into the ones that stay readable and the ones behind them.
     *
     * A 3D scene projected to 620px puts labels on top of each other — measured
     * on the live store, topics land a median 19px apart while their labels
     * average 187px wide, so overlap is guaranteed and no camera angle avoids
     * it. The winners keep full type. The losers are **not thrown away**: they
     * come back as `faded` so the caller can paint them as a ghost layer.
     * Dropping them outright made labels pop in and out as the camera turned,
     * because a small rotation is enough to swap which one wins; fading keeps
     * both on screen and lets opacity carry the depth instead.
     */
    function suppressOverlaps(boxes, options = {}) {
      const cell = Math.max(6, options.cell ?? 24);
      const width = options.width ?? 620;
      const height = options.height ?? 620;
      const list = Array.isArray(boxes) ? boxes.filter((b) => b && Number.isFinite(b.x) && Number.isFinite(b.y)) : [];
      if (list.length === 0) return { kept: [], faded: [], total: 0 };

      const ordered = list
        .slice()
        .sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (a.depth ?? 0) - (b.depth ?? 0));
      const grid = new Map();
      const kept = [];
      const faded = [];
      const cellsOf = (x0, y0, x1, y1) => {
        const keys = [];
        for (let c = Math.floor(x0 / cell); c <= Math.floor(x1 / cell); c += 1) {
          for (let r = Math.floor(y0 / cell); r <= Math.floor(y1 / cell); r += 1) keys.push(`${c},${r}`);
        }
        return keys;
      };

      for (const box of ordered) {
        const halfW = (Number(box.width) || 0) / 2;
        const halfH = (Number(box.height) || 0) / 2;
        const x0 = box.x - halfW;
        const x1 = box.x + halfW;
        const y0 = box.y - halfH;
        const y1 = box.y + halfH;
        // Genuinely off-canvas words are not painted at all: they are outside
        // the viewport, which is not the same thing as being behind something.
        if (x1 < 0 || y1 < 0 || x0 > width || y0 > height) continue;
        let hit = false;
        for (const key of cellsOf(x0, y0, x1, y1)) {
          const bucket = grid.get(key);
          if (!bucket) continue;
          for (const at of bucket) {
            const other = kept[at];
            if (x0 < other.x1 && x1 > other.x0 && y0 < other.y1 && y1 > other.y0) { hit = true; break; }
          }
          if (hit) break;
        }
        if (hit) {
          faded.push({ ...box, x0, y0, x1, y1 });
          continue;
        }
        kept.push({ ...box, x0, y0, x1, y1 });
        const at = kept.length - 1;
        for (const key of cellsOf(x0, y0, x1, y1)) {
          const bucket = grid.get(key);
          if (bucket) bucket.push(at);
          else grid.set(key, [at]);
        }
      }
      return { kept, faded, total: list.length };
    }

    /** Bucket size that makes a fact range readable: hours when it is one day. */
    function timelineGranularity(facts) {
      const stamps = (Array.isArray(facts) ? facts : [])
        .map((fact) => Date.parse(fact?.createdAt ?? ''))
        .filter(Number.isFinite);
      if (stamps.length === 0) return 'day';
      const span = Math.max(...stamps) - Math.min(...stamps);
      // One day or less: day columns would be a single bar, so use hours.
      return span <= 24 * 3600 * 1000 ? 'hour' : 'day';
    }

    /** Group facts into time buckets, counting each kind. Oldest bucket first. */
    function bucketFacts(facts, granularity = 'day') {
      const size = granularity === 'hour' ? 13 : 10; // 'YYYY-MM-DDTHH' vs 'YYYY-MM-DD'
      const buckets = new Map();
      for (const fact of Array.isArray(facts) ? facts : []) {
        const stamp = Date.parse(fact?.createdAt ?? '');
        if (!Number.isFinite(stamp)) continue;
        const key = new Date(stamp).toISOString().slice(0, size);
        const bucket = buckets.get(key) ?? { key, total: 0, kinds: {} };
        bucket.total += 1;
        const kind = fact.kind ?? 'fact';
        bucket.kinds[kind] = (bucket.kinds[kind] ?? 0) + 1;
        buckets.set(key, bucket);
      }
      return [...buckets.values()].sort((a, b) => a.key.localeCompare(b.key));
    }

    /**
     * Topics as wall cards, biggest first.
     *
     * The card carries its own kind split so the wall answers "what is this
     * about, and how much of it is decided vs still open" without a second
     * click. Facts per topic come from the fact list rather than the topic body,
     * because the body is a rendered markdown blob.
     */
    function groupTopics(topics, facts) {
      const byTopic = new Map();
      for (const fact of Array.isArray(facts) ? facts : []) {
        const key = fact?.topic;
        if (!key) continue;
        const row = byTopic.get(key) ?? { count: 0, kinds: {} };
        row.count += 1;
        const kind = fact.kind ?? 'fact';
        row.kinds[kind] = (row.kinds[kind] ?? 0) + 1;
        byTopic.set(key, row);
      }
      return (Array.isArray(topics) ? topics : [])
        .map((topic) => {
          const row = byTopic.get(topic.label) ?? { count: 0, kinds: {} };
          return {
            id: topic.id,
            label: topic.label ?? topic.id,
            body: topic.body ?? '',
            topic,
            count: row.count,
            kinds: row.kinds,
          };
        })
        .sort((a, b) => b.count - a.count || String(a.label).localeCompare(String(b.label)));
    }

    const VIEW_COLOR = {
      category: '#f2a65b',
      topic: '#7fd1b9',
      refined: '#8fb0ff',
      doc: '#e08fb0',
    };
    const KIND_COLOR = {
      decision: '#7fb2d1',
      fact: '#7fd1b9',
      open: '#e0b070',
      preference: '#b48fd0',
      pitfall: '#e08fb0',
      procedure: '#9fb4ff',
    };

    /**
     * Interactive 3D map of the memory store.
     *
     * The scene comes from `buildSpaceGraph` and the camera is the only thing
     * that moves: each frame projects the points, keeps the heaviest of whatever
     * does not overlap, and paints. Nothing is re-laid-out while orbiting, which
     * is what makes dragging and zooming cost 0.6ms instead of 400ms.
     */
    function MemoryMapView({ graph, loading, onSelect }) {
      const canvasRef = React.useRef(null);
      const stateRef = React.useRef({
        yaw: 0.6, pitch: -0.35, zoom: 1,
        tYaw: 0.6, tPitch: -0.35, tZoom: 1,
        w: 0, h: 0, dragging: false, lastX: 0, lastY: 0, moved: false,
        spin: false, t: 0, last: 0, fitZoom: 1, showFacts: false,
      });
      const mouseRef = React.useRef({ x: -1, y: -1, hover: null });
      const sceneRef = React.useRef([]);
      const keptRef = React.useRef({ kept: [], total: 0 });
      const measureRef = React.useRef(new Map());
      const rafRef = React.useRef(0);
      const loopRef = React.useRef(0);
      const [hidden, setHidden] = React.useState({});
      const [spin, setSpin] = React.useState(false);
      const [showFacts, setShowFacts] = React.useState(false);
      const [selected, setSelected] = React.useState(null);
      const hiddenRef = React.useRef({});
      const seedRef = React.useRef(null);
      const [shown, setShown] = React.useState({ kept: 0, faded: 0, total: 0 });

      hiddenRef.current = hidden;
      stateRef.current.spin = spin;
      stateRef.current.showFacts = showFacts;

      /** Measure a label once per (text, size) pair, not once per frame. */
      const widthOf = (ctx, text, size) => {
        const key = `${text}|${size.toFixed(1)}`;
        const cache = measureRef.current;
        const hit = cache.get(key);
        if (hit !== undefined) return hit;
        ctx.font = `600 ${size.toFixed(1)}px system-ui, sans-serif`;
        // The cache is keyed by exact size, so it cannot grow past one entry per
        // (label, size) the layout actually uses.
        const width = ctx.measureText(text).width;
        cache.set(key, width);
        return width;
      };

      /** Shorten a label to `maxWidth`, keeping the longest prefix that fits. */
      const clipToWidth = (ctx, text, size, maxWidth) => {
        if (widthOf(ctx, text, size) <= maxWidth) return text;
        let cut = text.length;
        while (cut > 2 && widthOf(ctx, `${text.slice(0, cut)}…`, size) > maxWidth) cut -= 1;
        return `${text.slice(0, cut)}…`;
      };
      const draw = () => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const st = stateRef.current;
        st.w = canvas.width;
        st.h = canvas.height;

        const bg = ctx.createLinearGradient(0, 0, 0, canvas.height);
        bg.addColorStop(0, '#0f1524');
        bg.addColorStop(0.55, '#0d1220');
        bg.addColorStop(1, '#080b14');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        let scene = sceneRef.current;
        if (!st.showFacts) scene = scene.filter((item) => item.node.kind !== 'refined');
        if (hiddenRef.current && Object.keys(hiddenRef.current).some((k) => hiddenRef.current[k])) {
          scene = scene.filter((item) => !hiddenRef.current[item.node.kind]);
        }
        if (scene.length === 0) {
          ctx.fillStyle = '#7c869a';
          ctx.font = '13px system-ui, sans-serif';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(loading ? '…' : '还没有记忆', canvas.width / 2, canvas.height / 2);
          return;
        }

        const cam = {
          yaw: st.yaw,
          pitch: st.pitch,
          zoom: st.zoom * st.fitZoom,
          distance: SPACE_CAMERA,
          width: canvas.width,
          height: canvas.height,
        };
        const boxes = [];
        for (const item of scene) {
          const p = projectPoint(item.node, cam);
          // `cam.zoom` already carries `fitZoom`, and `projectPoint` folds it
          // into `scale`. Multiplying by it again squared it: measured on the
          // live store that showed 20/249 labels with 12 topics instead of
          // 27/249 with 18, because bigger type loses the suppression grid.
          const size = item.size * p.scale;
          if (size < 6) continue;
          // Cap before measuring: the cap is what decides how many topics fit.
          const label = item.text.length > 4 && widthOf(ctx, item.text, size) > MAP_LABEL_MAX
            ? clipToWidth(ctx, item.text, size, MAP_LABEL_MAX)
            : item.text;
          const width = widthOf(ctx, label, size);
          boxes.push({
            ref: item,
            text: label,
            x: p.x,
            y: p.y,
            depth: p.depth,
            width: width + 3,
            height: size * 1.18 + 2,
            weight: item.weight,
            size,
          });
        }
        const result = suppressOverlaps(boxes, { width: canvas.width, height: canvas.height });
        keptRef.current = result;
        if (shown.kept !== result.kept.length || shown.faded !== result.faded.length) {
          setShown({ kept: result.kept.length, faded: result.faded.length, total: result.total });
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const selId = selected;
        const hoverId = mouseRef.current.hover;
        let nearest = Infinity;
        let farthest = -Infinity;
        for (const box of result.kept) {
          if (box.depth < nearest) nearest = box.depth;
          if (box.depth > farthest) farthest = box.depth;
        }
        // The faded layer spans both groups, so its depth ramp uses both too.
        for (const box of result.faded) {
          if (box.depth < nearest) nearest = box.depth;
          if (box.depth > farthest) farthest = box.depth;
        }
        const span = Math.max(1, farthest - nearest);
        const nearOf = (box) => 1 - Math.min(1, Math.max(0, (box.depth - nearest) / span));

        // Ghost layer first, so every readable word paints on top of it. These
        // are the labels that lost the overlap contest — they used to vanish, and
        // because a small rotation is enough to swap the winner, labels blinked
        // in and out while the camera turned. Keeping them at low opacity makes
        // the swap a fade instead of a flicker, and the viewer can still see that
        // something is back there.
        //
        // But they have to be capped. On the live store 224 of 253 labels lose the
        // contest, and drawing all of them at any alpha covers 127% of the canvas
        // — a fog bank that is *worse* than the disappearances. 40 ghosts is 29%
        // ink, which reads as depth rather than noise; the rest is reported by the
        // counter, so nothing is silently lost.
        const ghost = result.faded
          .slice()
          .sort((a, b) => a.depth - b.depth)
          .slice(0, GHOST_MAX);
        const ghostOrder = ghost.slice().sort((a, b) => b.depth - a.depth);
        for (const box of ghostOrder) {
          const item = box.ref;
          if (hoverId === item.node.id || selId === item.node.id) continue;
          ctx.font = `600 ${box.size.toFixed(1)}px system-ui, sans-serif`;
          ctx.globalAlpha = 0.08 + 0.14 * nearOf(box);
          ctx.fillStyle = item.color;
          ctx.fillText(box.text, box.x, box.y);
        }
        ctx.globalAlpha = 1;

        // Far first, so a near word paints over a distant one.
        const order = result.kept.slice().sort((a, b) => b.depth - a.depth);
        for (const box of order) {
          const item = box.ref;
          const isHover = hoverId === item.node.id;
          const isSel = selId === item.node.id;
          const near = nearOf(box);
          const alpha = isHover || isSel ? 1 : 0.3 + 0.7 * near * near;
          if (isHover || isSel) {
            ctx.save();
            ctx.globalAlpha = 0.2;
            ctx.fillStyle = item.color;
            ctx.font = `700 ${(box.size * 1.08).toFixed(1)}px system-ui, sans-serif`;
            ctx.fillText(box.text, box.x, box.y);
            ctx.restore();
          }
          ctx.font = `${isHover || isSel ? '700' : '600'} ${box.size.toFixed(1)}px system-ui, sans-serif`;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = item.color;
          ctx.fillText(box.text, box.x, box.y);
          ctx.globalAlpha = 1;
          if (isSel) {
            ctx.lineWidth = 1.4;
            ctx.strokeStyle = 'rgba(255,255,255,0.9)';
            ctx.strokeText(box.text, box.x, box.y);
          }
        }

        // A hovered or selected word that lives in the ghost layer gets promoted
        // to full opacity. Without this, pointing at a dimmed label would do
        // nothing visible, and selecting one would hide it — the ghost loop skips
        // both ids so they cannot be drawn twice at low alpha.
        for (const id of [hoverId, selId]) {
          if (!id) continue;
          const ghosted = result.faded.find((box) => box.ref.node.id === id);
          if (!ghosted) continue;
          ctx.font = `${id === selId ? '700' : '600'} ${ghosted.size.toFixed(1)}px system-ui, sans-serif`;
          ctx.globalAlpha = 1;
          ctx.fillStyle = ghosted.ref.color;
          ctx.fillText(ghosted.text, ghosted.x, ghosted.y);
          if (id === selId) {
            ctx.lineWidth = 1.4;
            ctx.strokeStyle = 'rgba(255,255,255,0.9)';
            ctx.strokeText(ghosted.text, ghosted.x, ghosted.y);
          }
        }
        ctx.globalAlpha = 1;

        if (result.faded.length > 0) {
          ctx.font = '11px system-ui, sans-serif';
          ctx.fillStyle = 'rgba(160,172,196,0.75)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
          const ghostShown = Math.min(result.faded.length, GHOST_MAX);
          ctx.fillText(
            `${result.kept.length} ${t.spaceClear} · ${ghostShown} ${t.spaceFaded}`,
            10,
            canvas.height - 9,
          );
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
        }
      };

      /** Rebuild the drawable scene. Runs on data or canvas size change only. */
      const buildScene = React.useCallback(() => {
        const nodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
        sceneRef.current = nodes
          .filter((node) => String(node.label ?? '') !== '')
          .map((node) => ({
            node,
            text: String(node.label ?? node.id),
            // Topics and categories carry the structure, so they win the
            // suppression contest against the facts packed around them.
            size: node.kind === 'category' ? 15
              : node.kind === 'topic' ? 10 + Math.min(4, (node.factCount ?? 0) * 0.12)
                : node.kind === 'doc' ? 8
                  : 7,
            weight: node.kind === 'category' ? 1e6
              : node.kind === 'topic' ? 1e5 + (node.factCount ?? 0)
                : node.kind === 'doc' ? 1e3 : (node.size ?? 4),
            color: VIEW_COLOR[node.kind] ?? '#9fb4ff',
          }));
        measureRef.current = new Map();
      }, [graph]);

      /** Fit once per scene/size change so the cloud does not jump while orbiting. */
      const fitView = React.useCallback(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const nodes = sceneRef.current.map((item) => item.node);
        stateRef.current.fitZoom = fitZoomFor(nodes, canvas.width, canvas.height);
      }, []);

      const requestDraw = React.useCallback(() => {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = requestAnimationFrame(draw);
      }, []);

      const tick = React.useCallback((timestamp) => {
        const st = stateRef.current;
        const dt = st.last ? Math.min(80, timestamp - st.last) : 16;
        st.last = timestamp;
        st.t += dt;
        if (st.spin && !st.dragging && mouseRef.current.hover === null) {
          st.tYaw += dt * 0.00015;
        }
        const ease = Math.min(1, dt / 90);
        st.yaw += (st.tYaw - st.yaw) * ease;
        st.pitch += (st.tPitch - st.pitch) * ease;
        st.zoom += (st.tZoom - st.zoom) * ease;
        draw();
        const moving = Math.abs(st.tYaw - st.yaw) > 0.0005
          || Math.abs(st.tPitch - st.pitch) > 0.0005
          || Math.abs(st.tZoom - st.zoom) > 0.0005;
        // Hover deliberately does NOT keep the loop alive: it used to, and since
        // every frame then re-laid out the cloud at ~400ms each, resting the
        // mouse on a word froze the panel to 2.5fps. Hover repaints once instead.
        if (moving || st.spin) {
          loopRef.current = requestAnimationFrame(tick);
        } else {
          loopRef.current = 0;
          st.last = 0;
        }
      }, []);

      const ensureLoop = React.useCallback(() => {
        if (loopRef.current) return;
        stateRef.current.last = 0;
        loopRef.current = requestAnimationFrame(tick);
      }, [tick]);

      React.useEffect(() => {
        buildScene();
        fitView();
        ensureLoop();
      }, [buildScene, fitView, ensureLoop]);

      React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const resize = () => {
          const rect = canvas.getBoundingClientRect();
          canvas.width = Math.max(280, Math.floor(rect.width || 500));
          canvas.height = Math.max(280, Math.floor(rect.height || 500));
          fitView();
          ensureLoop();
        };
        resize();
        window.addEventListener('resize', resize);
        return () => {
          window.removeEventListener('resize', resize);
          cancelAnimationFrame(loopRef.current);
          loopRef.current = 0;
          cancelAnimationFrame(rafRef.current);
        };
      }, [fitView, ensureLoop]);

      const onPointerDown = (event) => {
        const st = stateRef.current;
        st.dragging = true;
        st.moved = false;
        st.lastX = event.clientX;
        st.lastY = event.clientY;
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* ignore */ }
      };
      const onPointerMove = (event) => {
        const canvas = event.currentTarget;
        const st = stateRef.current;
        const rect = canvas.getBoundingClientRect();
        const mx = event.clientX - rect.left;
        const my = event.clientY - rect.top;
        mouseRef.current.x = mx;
        mouseRef.current.y = my;
        if (st.dragging) {
          const dx = event.clientX - st.lastX;
          const dy = event.clientY - st.lastY;
          if (Math.abs(dx) + Math.abs(dy) > 2) st.moved = true;
          st.tYaw += dx * 0.008;
          st.tPitch = Math.max(-1.4, Math.min(1.4, st.tPitch - dy * 0.008));
          st.lastX = event.clientX;
          st.lastY = event.clientY;
          ensureLoop();
          return;
        }
        // Every painted word is hit-testable now, including the dimmed ones:
        // they are still on screen, and pointing at one promotes it to full
        // opacity so the ghost layer stays inspectable. Clear words win any
        // overlap, because they are the ones the eye is meant to follow.
        let found = null;
        for (const box of keptRef.current.kept) {
          if (mx >= box.x0 && mx <= box.x1 && my >= box.y0 && my <= box.y1) {
            if (!found || box.weight > found.weight) found = box;
          }
        }
        if (!found) {
          for (const box of keptRef.current.faded) {
            if (mx >= box.x0 && mx <= box.x1 && my >= box.y0 && my <= box.y1) {
              if (!found || box.weight > found.weight) found = box;
            }
          }
        }
        const next = found ? found.ref.node.id : null;
        if (next !== mouseRef.current.hover) {
          mouseRef.current.hover = next;
          // One repaint for the highlight — the loop stays idle.
          requestDraw();
        }
      };
      const onPointerUp = (event) => {
        const st = stateRef.current;
        const wasDrag = st.moved;
        st.dragging = false;
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
        if (wasDrag) return;
        const id = mouseRef.current.hover;
        if (id) {
          const item = sceneRef.current.find((entry) => entry.node.id === id);
          if (item) {
            setSelected((prev) => (prev === id ? null : id));
            if (onSelect) onSelect(item.node);
          }
        } else {
          setSelected(null);
        }
        requestDraw();
      };
      const onWheel = (event) => {
        event.preventDefault();
        const st = stateRef.current;
        st.tZoom = Math.max(0.3, Math.min(5, st.tZoom * (event.deltaY < 0 ? 1.12 : 0.89)));
        ensureLoop();
      };
      const resetView = () => {
        const st = stateRef.current;
        st.tYaw = 0.6;
        st.tPitch = -0.35;
        st.tZoom = 1;
        setSelected(null);
        fitView();
        ensureLoop();
      };

      const groups = Array.isArray(graph?.groups) ? graph.groups : [];
      const anyHidden = Object.values(hidden).some(Boolean);
      const selectedItem = selected ? sceneRef.current.find((entry) => entry.node.id === selected) : null;
      return h('div', { className: 'ad-space' },
        h('div', { className: 'ad-space-tools' },
          h('button', {
            type: 'button',
            className: `ad-space-tool${spin ? ' ad-space-tool-on' : ''}`,
            onClick: () => { setSpin((prev) => !prev); ensureLoop(); },
          }, spin ? t.spaceSpinOn : t.spaceSpinOff),
          h('button', { type: 'button', className: 'ad-space-tool', onClick: resetView }, t.spaceReset),
          h('button', {
            type: 'button',
            className: `ad-space-tool${showFacts ? ' ad-space-tool-on' : ''}`,
            onClick: () => {
              setShowFacts((prev) => !prev);
              measureRef.current = new Map();
              ensureLoop();
            },
          }, t.spaceFactsLayer),
          h('span', { className: 'ad-space-count' },
            `${shown.kept} ${t.spaceClear} · ${Math.min(shown.faded, GHOST_MAX)} ${t.spaceFaded} / ${shown.total} ${t.spaceWords}`),
        ),
        h('canvas', {
          ref: canvasRef,
          className: 'ad-space-canvas',
          onPointerDown,
          onPointerMove,
          onPointerUp,
          onPointerLeave: () => {
            if (mouseRef.current.hover !== null) {
              mouseRef.current.hover = null;
              requestDraw();
            }
          },
          onWheel,
        }),
        groups.length > 0
          ? h('div', { className: 'ad-space-legend' }, groups.map((group) => h('button', {
            type: 'button',
            key: group.kind,
            className: `ad-space-legend-item${hidden[group.kind] ? ' ad-space-legend-off' : ''}`,
            onClick: () => { setHidden((prev) => ({ ...prev, [group.kind]: !prev[group.kind] })); ensureLoop(); },
          },
            h('i', { className: 'ad-space-dot', style: { background: VIEW_COLOR[group.kind] } }),
            `${group.label} (${group.count})`,
          )))
          : null,
        selectedItem
          ? h('div', { className: 'ad-space-detail' },
            h('div', { className: 'ad-space-detail-head' },
              h('i', { className: 'ad-space-dot', style: { background: selectedItem.color } }),
              h('strong', null, selectedItem.node.body ?? selectedItem.text),
              h('button', { type: 'button', className: 'ad-space-detail-x', onClick: () => { setSelected(null); requestDraw(); } }, '×'),
            ),
            h('div', { className: 'ad-hint' },
              `${selectedItem.node.kind ?? ''}`
              + `${selectedItem.node.topic ? ` · ${selectedItem.node.topic}` : ''}`
              + `${selectedItem.node.factCount != null ? ` · ${selectedItem.node.factCount} 条` : ''}`),
          )
          : null,
        h('div', { className: 'ad-hint' }, anyHidden ? t.spaceFiltered : t.spaceTip),
      );
    }

    /**
     * Facts over time, stacked by kind.
     *
     * Only 15% of the store fits on the 3D canvas at a readable size, so the
     * timeline is what actually shows the whole archive: it needs one bar per
     * time bucket, not one label per fact. Bucket size picks itself — hours when
     * the range is a single day, days otherwise — because the live store covers
     * 23 days but 71% of its facts land on one of them.
     */
    function TimelineView({ facts, onPick }) {
      const granularity = React.useMemo(() => timelineGranularity(facts), [facts]);
      const buckets = React.useMemo(() => bucketFacts(facts, granularity), [facts, granularity]);
      const [active, setActive] = React.useState(null);
      const [kindFilter, setKindFilter] = React.useState('');

      const kinds = React.useMemo(() => {
        const seen = new Set();
        for (const bucket of buckets) Object.keys(bucket.kinds).forEach((k) => seen.add(k));
        return [...seen].sort();
      }, [buckets]);

      const visible = buckets.map((bucket) => {
        if (!kindFilter) return bucket;
        return { ...bucket, total: bucket.kinds[kindFilter] ?? 0 };
      });
      const peak = Math.max(1, ...visible.map((bucket) => bucket.total));
      const total = visible.reduce((sum, bucket) => sum + bucket.total, 0);

      const bucketFactsOf = (key) => (Array.isArray(facts) ? facts : []).filter((fact) => {
        const stamp = Date.parse(fact?.createdAt ?? '');
        if (!Number.isFinite(stamp)) return false;
        return new Date(stamp).toISOString().slice(0, granularity === 'hour' ? 13 : 10) === key;
      });

      return h('div', { className: 'ad-card ad-timeline' },
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.timelineTitle),
          h('span', { className: 'ad-hint' }, `${buckets.length} ${granularity === 'hour' ? t.timelineHours : t.timelineDays} · ${total} ${t.timelineFacts}`),
        ),
        h('div', { className: 'ad-row ad-seg' },
          h('button', {
            type: 'button',
            className: `ad-seg-item${kindFilter === '' ? ' ad-seg-on' : ''}`,
            onClick: () => setKindFilter(''),
          }, t.timelineAll),
          kinds.map((kind) => h('button', {
            type: 'button',
            key: kind,
            className: `ad-seg-item${kindFilter === kind ? ' ad-seg-on' : ''}`,
            onClick: () => setKindFilter(kindFilter === kind ? '' : kind),
          }, `${kind} (${buckets.reduce((sum, bucket) => sum + (bucket.kinds[kind] ?? 0), 0)})`)),
        ),
        h('div', { className: 'ad-timeline-plot' },
          visible.map((bucket) => {
            const heightPct = Math.max(1, Math.round((bucket.total / peak) * 100));
            return h('button', {
              type: 'button',
              key: bucket.key,
              className: `ad-timeline-bar${active === bucket.key ? ' ad-timeline-bar-on' : ''}`,
              title: `${bucket.key} · ${bucket.total}`,
              onClick: () => setActive(active === bucket.key ? null : bucket.key),
            },
              h('span', { className: 'ad-timeline-fill', style: { height: `${heightPct}%` } },
                kinds.map((kind) => {
                  const n = bucket.kinds[kind] ?? 0;
                  if (n === 0) return null;
                  return h('span', {
                    key: kind,
                    className: 'ad-timeline-seg',
                    style: { flex: `${n} 0 0`, background: KIND_COLOR[kind] ?? '#7fb2d9' },
                  });
                }),
              ),
              h('span', { className: 'ad-timeline-tick' },
                granularity === 'hour' ? bucket.key.slice(11, 13) + 'h' : bucket.key.slice(5)),
              h('span', { className: 'ad-timeline-n' }, String(bucket.total)),
            );
          }),
        ),
        h('div', { className: 'ad-timeline-legend' },
          kinds.map((kind) => h('span', { key: kind, className: 'ad-space-legend-item' },
            h('i', { className: 'ad-space-dot', style: { background: KIND_COLOR[kind] ?? '#7fb2d9' } }),
            kind,
          ))),
        active
          ? h('div', { className: 'ad-timeline-detail' },
            h('div', { className: 'ad-item-title' }, `${active} · ${bucketFactsOf(active).length} ${t.timelineFacts}`),
            bucketFactsOf(active).slice(0, 40).map((fact) => h('div', { className: 'ad-item', key: fact.id },
              h('div', { className: 'ad-item-body' }, fact.text),
              h('div', { className: 'ad-session-facts' },
                h('span', { className: 'ad-tag ad-tag-mute' }, fact.kind),
                h('span', { className: 'ad-tag' }, fact.topic ?? '—'),
                h('span', { className: 'ad-hint' }, `^${fact.id}`),
                onPick ? h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: () => onPick(fact) }, t.timelineJump) : null,
              ),
            )),
          )
          : h('div', { className: 'ad-hint' }, t.timelineTip),
      );
    }

    /**
     * Every topic as a card, biggest first.
     *
     * This is the view that answers "what is in here" without a size budget:
     * 116 cards carry all 2447 facts, where the 3D canvas can show about 120
     * labels and the timeline shows counts but not names.
     */
    function TopicWallView({ topics, facts, onPick }) {
      const rows = React.useMemo(() => groupTopics(topics, facts), [topics, facts]);
      const [open, setOpen] = React.useState(null);
      const factsOf = (label) => (Array.isArray(facts) ? facts : []).filter((fact) => fact.topic === label);

      if (rows.length === 0) return h('div', { className: 'ad-card' }, h('div', { className: 'ad-hint' }, t.wallEmpty));

      return h('div', { className: 'ad-card' },
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.wallTitle),
          h('span', { className: 'ad-hint' }, `${rows.length} ${t.wallTopics} · ${rows.reduce((sum, row) => sum + row.count, 0)} ${t.timelineFacts}`),
        ),
        h('div', { className: 'ad-wall' },
          rows.map((row) => {
            const kinds = Object.keys(row.kinds).sort();
            const isOpen = open === row.id;
            return h('div', { key: row.id, className: `ad-wall-card${isOpen ? ' ad-wall-card-on' : ''}` },
              h('button', {
                type: 'button',
                className: 'ad-wall-head',
                onClick: () => setOpen(isOpen ? null : row.id),
              },
                h('span', { className: 'ad-wall-n' }, String(row.count)),
                h('span', { className: 'ad-wall-title' }, row.label),
              ),
              h('div', { className: 'ad-wall-bar' },
                kinds.map((kind) => h('span', {
                  key: kind,
                  className: 'ad-wall-seg',
                  title: `${kind}: ${row.kinds[kind]}`,
                  style: { flex: `${row.kinds[kind]} 0 0`, background: KIND_COLOR[kind] ?? '#7fb2d9' },
                }))),
              isOpen
                ? h('div', { className: 'ad-wall-facts' },
                  factsOf(row.label).map((fact) => h('div', { className: 'ad-wall-fact', key: fact.id },
                    h('span', { className: 'ad-tag ad-tag-mute' }, fact.kind),
                    h('span', { className: 'ad-wall-fact-text' }, fact.text),
                    onPick ? h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: () => onPick(fact) }, t.timelineJump) : null,
                  )))
                : null,
            );
          }),
        ),
      );
    }

    /** The three memory views behind one switcher. */
    function MemoryViews({ graph, topics, facts, loading, onSelect, onPick }) {
      const [view, setView] = React.useState('map');
      return h('div', { className: 'ad-views' },
        h('div', { className: 'ad-row ad-seg' },
          [
            ['map', t.viewMap, graph?.nodes?.length ?? 0],
            ['timeline', t.viewTimeline, facts?.length ?? 0],
            ['wall', t.viewWall, topics?.length ?? 0],
          ].map(([key, label, count]) => h('button', {
            type: 'button',
            key,
            className: `ad-seg-item${view === key ? ' ad-seg-on' : ''}`,
            onClick: () => setView(key),
          }, `${label} (${count})`)),
        ),
        view === 'map'
          ? h(MemoryMapView, { graph, loading, onSelect })
          : view === 'timeline'
            ? h(TimelineView, { facts, onPick })
            : h(TopicWallView, { topics, facts, onPick }),
      );
    }


    // ── main page ──────────────────────────────────────────────────────────
    function PanelPage() {
      const [tab, setTab] = React.useState('overview');
      const [status, setStatus] = React.useState(null);
      const [sessionList, setSessionList] = React.useState([]);
      const [memoryList, setMemoryList] = React.useState([]);
      const [skillList, setSkillList] = React.useState([]);
      const [quotaBusy, setQuotaBusy] = React.useState(false);
      const [quotaNote, setQuotaNote] = React.useState('');
      // The composer's own model catalogue; null until /models answers.
      const [modelCatalog, setModelCatalog] = React.useState(null);
      const [autocommit, setAutocommit] = React.useState(null);
      const [autocommitBusy, setAutocommitBusy] = React.useState(false);
      const [autocommitNote, setAutocommitNote] = React.useState('');
      const [run, setRun] = React.useState(null);
      const [error, setError] = React.useState('');
      const [notice, setNotice] = React.useState('');
      const [loading, setLoading] = React.useState(true);
      const [selected, setSelected] = React.useState(() => new Set());
      const [filter, setFilter] = React.useState('');
      const [memoryFilter, setMemoryFilter] = React.useState('');
      const [openMemory, setOpenMemory] = React.useState(null);
      const [openSkill, setOpenSkill] = React.useState(null);
      const [draft, setDraft] = React.useState(null);
      // memory layer
      const [topicList, setTopicList] = React.useState([]);
      const [factList, setFactList] = React.useState([]);
      const [invalidated, setInvalidated] = React.useState([]);
      const [factStats, setFactStats] = React.useState(null);
      const [showInvalidated, setShowInvalidated] = React.useState(false);
      const [memoryView, setMemoryView] = React.useState('topics');
      // Set when the timeline or wall sends the user to a specific fact.
      const [factFocus, setFactFocus] = React.useState(null);
      const [recallQuery, setRecallQuery] = React.useState('');
      const [recallResult, setRecallResult] = React.useState(null);
      const [consolidating, setConsolidating] = React.useState(false);
      // incremental live capture + self-check
      const [liveList, setLiveList] = React.useState([]);
      const [liveStats, setLiveStats] = React.useState(null);
      const [liveBusy, setLiveBusy] = React.useState(false);
      const [checkReport, setCheckReport] = React.useState(null);
      const [mergeSkillsOn, setMergeSkillsOn] = React.useState(false);
      // overview 3D space + one-click tidy / archive
      const [spaceGraph, setSpaceGraph] = React.useState(null);
      const [spaceLoading, setSpaceLoading] = React.useState(false);
      const [organizing, setOrganizing] = React.useState(false);
      const [archiving, setArchiving] = React.useState(false);
      const [archiveDays, setArchiveDays] = React.useState(30);
      const [spaceDetail, setSpaceDetail] = React.useState(null);
      // governance layer: rules / conflicts / adjudication
      const [ruleList, setRuleList] = React.useState([]);
      const [ruleConflicts, setRuleConflicts] = React.useState([]);
      const [rulesLoading, setRulesLoading] = React.useState(false);
      const [ruleBusy, setRuleBusy] = React.useState('');

      const loadStatus = React.useCallback(() => {
        return fetchView(API.status)
          .then((data) => {
            setStatus(data);
            setRun(data?.run ?? null);
            setDraft((current) => current ?? (data?.settings ? { ...data.settings } : null));
            setError('');
          })
          .catch((caught) => setError(String(caught?.message ?? caught)))
          .finally(() => setLoading(false));
      }, []);

      // Read the chat composer's catalogue once: the Settings picker and the
      // distiller fallback chain must agree with the dialog, not invent a list.
      const loadModels = React.useCallback(() => {
        return fetchView(API.models)
          .then((data) => setModelCatalog(data ?? null))
          .catch(() => setModelCatalog({ available: false, groups: [], failures: [] }));
      }, []);

      // The panel reads the same record the scheduler writes, so a manual
      // "check now" and the timer can never disagree about what happened.
      const loadAutocommit = React.useCallback(() => {
        return fetchView(API.autocommit)
          .then((data) => setAutocommit(data ?? null))
          .catch(() => setAutocommit(null));
      }, []);

      const loadSessions = React.useCallback(() => {
        return fetchView(API.sessions)
          .then((data) => setSessionList(Array.isArray(data?.sessions) ? data.sessions : []))
          .catch((caught) => setError(String(caught?.message ?? caught)));
      }, []);

      const loadMemories = React.useCallback(() => {
        return fetchView(API.memories)
          .then((data) => setMemoryList(Array.isArray(data?.memories) ? data.memories : []))
          .catch((caught) => setError(String(caught?.message ?? caught)));
      }, []);

      const loadSkills = React.useCallback(() => {
        return fetchView(API.skills)
          .then((data) => setSkillList(Array.isArray(data?.skills) ? data.skills : []))
          .catch((caught) => setError(String(caught?.message ?? caught)));
      }, []);

      /**
       * Tidy the visible catalogue.
       *
       * Dry run first, then apply: both numbers come from the same server
       * function, so the panel cannot promise one count and withdraw another.
       * Nothing is deleted — a withdrawn skill keeps its store copy.
       */
      const organizeQuota = React.useCallback(async () => {
        setQuotaBusy(true);
        setQuotaNote('');
        setError('');
        try {
          const preview = await postJson(API.quota, { apply: false });
          if (!(Number(preview?.wouldWithdraw) > 0)) {
            setQuotaNote(t.quotaTight);
            return;
          }
          const done = await postJson(API.quota, { apply: true });
          setQuotaNote(`${t.quotaWithdrawn} ${Number(done?.withdrawn) || 0}`);
          await loadSkills();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setQuotaBusy(false);
        }
      }, [loadSkills, t]);

      const loadMemoryLayer = React.useCallback(() => {
        return fetchView(API.facts)
          .then((data) => {
            setTopicList(Array.isArray(data?.topics) ? data.topics : []);
            setFactList(Array.isArray(data?.facts) ? data.facts : []);
            setInvalidated(Array.isArray(data?.invalidated) ? data.invalidated : []);
            setFactStats(data?.stats ?? null);
          })
          .catch((caught) => setError(String(caught?.message ?? caught)));
      }, []);

      const loadLive = React.useCallback(() => {
        return fetchView(API.live)
          .then((data) => {
            setLiveList(Array.isArray(data?.sessions) ? data.sessions : []);
            setLiveStats({
              total: data?.total ?? 0,
              capturing: data?.capturing ?? 0,
              pending: data?.pending ?? 0,
              stats: data?.stats ?? null,
            });
          })
          .catch((caught) => setError(String(caught?.message ?? caught)));
      }, []);



      React.useEffect(() => {
        loadStatus();
        loadSessions();
        loadMemories();
        loadSkills();
        loadMemoryLayer();
        loadLive();
        loadModels();
        loadAutocommit();
      }, [loadStatus, loadSessions, loadMemories, loadSkills, loadMemoryLayer, loadLive, loadModels, loadAutocommit]);

      const loadSpace = React.useCallback(() => {
        setSpaceLoading(true);
        return fetchView(API.space)
          .then((data) => setSpaceGraph(data?.ok ? data : null))
          .catch((caught) => setError(String(caught?.message ?? caught)))
          .finally(() => setSpaceLoading(false));
      }, []);
      // The space graph is a derived view; refresh it whenever the store changes.
      React.useEffect(() => {
        loadSpace();
      }, [loadSpace]);

      /**
       * Load the governance layer (rules, conflicts).
       *
       * Lazy by tab: nothing about rules is fetched until the panel is opened, so
       * a profile that never uses rules pays nothing.
       */
      const loadRules = React.useCallback(() => {
        setRulesLoading(true);
        return fetchView(`${API.rules}?action=list`)
          .then((data) => {
            setRuleList(Array.isArray(data?.rules) ? data.rules : []);
            setRuleConflicts(Array.isArray(data?.conflicts) ? data.conflicts : []);
          })
          .catch((caught) => setError(String(caught?.message ?? caught)))
          .finally(() => setRulesLoading(false));
      }, []);

      React.useEffect(() => {
        if (tab !== 'settings') return;
        loadRules();
      }, [tab, loadRules]);

      const ruleAction = async (payload, label) => {
        setRuleBusy(label);
        try {
          const data = await postJson(API.rules, payload);
          if (data?.ok === false) throw new Error(data?.error ?? 'rule action failed');
          await loadRules();
          setNotice(t.ruleDone);
          setTimeout(() => setNotice(''), 2200);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setRuleBusy('');
        }
      };

      // Poll only while a batch is running: a permanent interval here would spin
      // the machine for a panel nobody is looking at.
      const running = run && run.phase === 'running';
      React.useEffect(() => {
        if (!running) return undefined;
        const timer = setInterval(() => {
          fetchView(API.run)
            .then((data) => {
              setRun(data?.run ?? null);
              if (!data?.run || data.run.phase !== 'running') {
                loadStatus();
                loadSessions();
                loadMemories();
                loadSkills();
                loadLive();
              }
            })
            .catch(() => {});
        }, 1200);
        return () => clearInterval(timer);
      }, [running, loadStatus, loadSessions, loadMemories, loadSkills, loadLive]);

      const toggleSession = (sessionId) => {
        setSelected((current) => {
          const next = new Set(current);
          if (next.has(sessionId)) next.delete(sessionId);
          else next.add(sessionId);
          return next;
        });
      };

      const selectPending = () => {
        const pending = sessionList
          .filter((session) => session.present && !session.pinned && !session.cleanedAt && !session.digestedAt)
          .slice(0, 200);
        setSelected(new Set(pending.map((session) => session.sessionId)));
      };

      const startDigest = async (ids) => {
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.digest, { sessionIds: ids });
          if (result?.started) {
            setNotice(`${t.progress}: ${result.count}`);
            setSelected(new Set());
            setTab('overview');
          } else {
            setNotice(String(result?.message ?? ''));
          }
          await loadStatus();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      const runCleanup = async () => {
        if (!window.confirm(t.confirmCleanup)) return;
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.cleanup, { allDigested: true, onlyDigested: true });
          setNotice(`${t.freed}: ${formatBytes(result?.freed)} (${result?.cleaned ?? 0})`);
          await Promise.all([loadStatus(), loadSessions()]);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };


      const runOrganize = async () => {
        if (!window.confirm(t.confirmOrganize)) return;
        setOrganizing(true);
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.organize, { mergeSkills: mergeSkillsOn, pruneStale: true });
          setCheckReport(result ?? null);
          setNotice(`${t.organizeDone}: ${result?.retiredFacts ?? 0}`);
          await Promise.all([loadMemoryLayer(), loadStatus(), loadSpace()]);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setOrganizing(false);
        }
      };

      const runArchiveIdle = async () => {
        setArchiving(true);
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.archiveIdle, { days: archiveDays });
          setNotice(`${t.archiveDone}: ${result?.archived ?? 0}`);
          await Promise.all([loadStatus(), loadSessions(), loadSpace()]);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setArchiving(false);
        }
      };

      const runArchiveSelected = async (ids) => {
        if (!window.confirm(t.confirmArchive)) return;
        setArchiving(true);
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.archive, { sessionIds: ids });
          setNotice(`${t.archiveDone}: ${result?.archived ?? 0}`);
          await Promise.all([loadStatus(), loadSessions(), loadSpace()]);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setArchiving(false);
        }
      };

      const runAutocommit = async (action) => {
        setAutocommitBusy(true);
        setAutocommitNote('');
        try {
          const result = await postJson(API.autocommit, { action });
          const rows = Array.isArray(result?.results) ? result.results : [];
          const written = rows.filter((row) => row.action === 'commit' || row.action === 'squash').length;
          setAutocommitNote(`${t.acChecked} ${rows.length} · ${written}`);
          await loadAutocommit();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setAutocommitBusy(false);
        }
      };
      const saveSettings = async (patch) => {
        setError('');
        setNotice('');
        try {
          const result = await postJson(API.settings, patch);
          if (result?.settings) setDraft({ ...result.settings });
          setNotice(t.saved);
          await loadStatus();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      const openMemoryDetail = async (sessionId) => {
        if (openMemory && openMemory.sessionId === sessionId) {
          setOpenMemory(null);
          return;
        }
        try {
          const result = await fetchView(withParams(API.memory, { sessionId }));
          setOpenMemory(result);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      const openSkillDetail = async (slug) => {
        if (openSkill && openSkill.slug === slug) {
          setOpenSkill(null);
          return;
        }
        try {
          const result = await fetchView(withParams(API.skill, { name: slug }));
          setOpenSkill(result);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      const counts = status?.counts ?? {};
      const settings = draft ?? status?.settings ?? {};
      const autoOn = settings.autoEnabled === true;

      const visibleSessions = React.useMemo(() => {
        const q = filter.trim().toLowerCase();
        const list = sessionList.filter((session) => {
          if (q === '') return true;
          return `${session.sessionId} ${session.digestTitle ?? ''} ${session.workspaceSlug ?? ''}`.toLowerCase().includes(q);
        });
        // Unhandled first — that is what the user came here to act on.
        return list.sort((a, b) => {
          const rank = (session) => (session.cleanedAt ? 3 : session.digestedAt ? 2 : session.present ? 0 : 1);
          return rank(a) - rank(b) || (b.bytes || 0) - (a.bytes || 0);
        });
      }, [sessionList, filter]);

      const visibleMemories = React.useMemo(() => {
        const q = memoryFilter.trim().toLowerCase();
        if (q === '') return memoryList;
        return memoryList.filter((entry) => `${entry.title} ${entry.summary} ${(entry.tags ?? []).join(' ')}`.toLowerCase().includes(q));
      }, [memoryList, memoryFilter]);

      const overview = h(React.Fragment, null,
        h('div', { className: 'ad-card' },
          h('div', { className: 'ad-row' },
            h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.title),
            autoOn
              ? h('span', { className: 'ad-tag ad-tag-ok' }, t.autoOn)
              : h('span', { className: 'ad-tag ad-tag-mute' }, t.autoOff),
            status?.llm && status.llm.ready
              ? h('span', { className: 'ad-tag ad-tag-ok' }, t.llmReady)
              : h('span', { className: 'ad-tag ad-tag-err', title: status?.llm?.note ?? '' }, t.llmNotReady),
          ),
          h('div', { className: 'ad-stats' },
            h(Stat, { label: t.statArchived, value: formatCount(counts.archived) }),
            h(Stat, { label: t.statLogs, value: formatBytes(status?.bytes?.archivedLogs) }),
            h(Stat, { label: t.statDigested, value: formatCount(counts.memories) }),
            h(Stat, { label: t.statPending, value: formatCount(counts.pending) }),
            h(Stat, { label: t.statSkills, value: formatCount(counts.skills) }),
            h(Stat, { label: t.statFreed, value: formatBytes(status?.bytes?.freed) }),
          ),
          !autoOn ? h('div', { className: 'ad-hint' }, t.autoOffHint) : null,
          status?.llm && !status.llm.ready ? h('div', { className: 'ad-hint' }, t.llmHint) : null,
          h('div', { className: 'ad-kv' },
            h('span', { className: 'ad-kv-k' }, t.storeRoot),
            h('span', { className: 'ad-kv-v', title: status?.store?.root ?? '' }, status?.store?.root ?? t.empty),
            h('span', { className: 'ad-kv-k' }, t.allLogs),
            h('span', { className: 'ad-kv-v' }, `${formatBytes(status?.bytes?.allLogs)} · ${counts.present ?? 0}/${counts.archived ?? 0}`),
          ),
          h('div', { className: 'ad-row' },
            h('button', {
              type: 'button',
              className: 'ad-btn ad-btn-primary',
              disabled: running || (counts.pending ?? 0) === 0,
              onClick: () => startDigest([]),
            }, `${t.digestPending}${counts.pending ? ` (${counts.pending})` : ''}`),
            h('button', {
              type: 'button',
              className: 'ad-btn ad-btn-ghost',
              disabled: !running,
              onClick: () => postJson(API.stop, {}).catch((caught) => setError(String(caught?.message ?? caught))),
            }, t.stop),
            h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: () => { loadStatus(); loadSessions(); loadMemories(); loadSkills(); } }, t.reload),
          ),
        ),

        running
          ? h('div', { className: 'ad-card' },
              h('div', { className: 'ad-row' },
                h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.progress),
                h('span', { className: 'ad-hint' }, `${run.done ?? 0}/${run.total ?? 0}`),
              ),
              h('div', { className: 'ad-progress' },
                h('div', {
                  className: 'ad-progress-fill',
                  style: { width: `${Math.min(100, Math.round((100 * (run.done ?? 0)) / Math.max(1, run.total ?? 1)))}%` },
                }),
              ),
              run.current ? h('div', { className: 'ad-hint' }, shortId(run.current)) : null,
              Array.isArray(run.results) && run.results.length > 0
                ? h('div', null, run.results.slice(-6).map((entry) => h('div', { className: 'ad-session-facts', key: entry.sessionId },
                    h('span', { className: entry.ok ? 'ad-tag ad-tag-ok' : 'ad-tag ad-tag-err' }, entry.code),
                    h('span', null, entry.title ?? shortId(entry.sessionId)),
                  )))
                : null,
            )
          : null,

        h('div', { className: 'ad-card' },
          h('div', { className: 'ad-card-title' }, t.cleanupTitle),
          h('div', { className: 'ad-hint' }, t.cleanupHint),
          h('div', { className: 'ad-row' },
            h('select', {
              className: 'ad-select',
              value: settings.cleanupMode ?? 'off',
              onChange: (event) => saveSettings({ cleanupMode: event.target.value }),
            },
              h('option', { value: 'off' }, t.cleanupModeOff),
              h('option', { value: 'logs' }, t.cleanupModeLogs),
              h('option', { value: 'dir' }, t.cleanupModeDir),
              h('option', { value: 'trash' }, t.cleanupModeTrash),
            ),
            h('input', {
              className: 'ad-input ad-input-num',
              type: 'number',
              min: 0,
              max: 3650,
              value: settings.cleanupMinAgeDays ?? 7,
              onChange: (event) => setDraft({ ...settings, cleanupMinAgeDays: Number(event.target.value) || 0 }),
              onBlur: (event) => saveSettings({ cleanupMinAgeDays: Number(event.target.value) || 0 }),
            }),
            h('span', { className: 'ad-hint' }, t.minAge),
            h('button', {
              type: 'button',
              className: 'ad-btn ad-btn-ghost ad-btn-danger',
              disabled: running || (counts.digested ?? 0) === 0 || (settings.cleanupMode ?? 'off') === 'off',
              onClick: runCleanup,
            }, t.cleanupRun),
          ),
        ),
        h('div', { className: 'ad-card' },
          h('div', { className: 'ad-row' },
            h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.spaceTitle),
            h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: loadSpace, disabled: spaceLoading }, t.reload),
          ),
          h('div', { className: 'ad-hint' }, t.spaceHint),
          h(MemoryViews, {
            graph: spaceGraph,
            topics: topicList,
            facts: factList,
            loading: spaceLoading,
            onSelect: setSpaceDetail,
            onPick: (fact) => { setFactFocus(fact.id); setMemoryView('facts'); setTab('memory'); },
          }),
          spaceDetail
            ? h('div', { className: 'ad-item' },
                h('div', { className: 'ad-item-title', onClick: () => setSpaceDetail(null) }, `${t.spaceDetail} — ${spaceDetail.kind}`),
                h('div', { className: 'ad-session-facts' },
                  h('span', null, spaceDetail.label ?? spaceDetail.id),
                  h('span', null, spaceDetail.kind),
                  spaceDetail.factCount != null ? h('span', null, `${spaceDetail.factCount} facts`) : null,
                ),
                typeof spaceDetail.text === 'string' && spaceDetail.text ? h('div', { className: 'ad-pre' }, spaceDetail.text) : null,
              )
            : null,
          h('div', { className: 'ad-row' },
            h('button', {
              type: 'button',
              className: 'ad-btn ad-btn-primary',
              disabled: organizing,
              onClick: runOrganize,
            }, organizing ? t.organizing : t.organize),
            h('span', { className: 'ad-hint' }, t.archiveIdleDays),
            h('input', {
              className: 'ad-input ad-input-num',
              type: 'number',
              min: 1,
              max: 3650,
              value: archiveDays,
              onChange: (event) => setArchiveDays(Math.max(1, Math.min(3650, Number(event.target.value) || 30))),
            }),
            h('button', {
              type: 'button',
              className: 'ad-btn ad-btn-ghost',
              disabled: archiving,
              onClick: runArchiveIdle,
            }, archiving ? t.archiving : t.archiveIdle),
          ),
        ),
      );

      const sessionsTab = h('div', { className: 'ad-card' },
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, `${t.tabSessions} (${sessionList.length})`),
          h('span', { className: 'ad-hint' }, `${t.selected}: ${selected.size}`),
        ),
        h('div', { className: 'ad-row' },
          h('input', {
            className: 'ad-input',
            type: 'search',
            placeholder: t.filterSessions,
            value: filter,
            onChange: (event) => setFilter(event.target.value),
          }),
        ),
        h('div', { className: 'ad-row' },
          h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: selectPending }, t.selectAll),
          h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: () => setSelected(new Set()) }, t.selectNone),
          h('button', {
            type: 'button',
            className: 'ad-btn ad-btn-primary',
            disabled: running || selected.size === 0,
            onClick: () => startDigest([...selected]),
          }, `${t.digestSelected} (${selected.size})`),
          h('button', {
            type: 'button',
            className: 'ad-btn ad-btn-ghost',
            disabled: running || archiving || selected.size === 0,
            onClick: () => runArchiveSelected([...selected]),
          }, archiving ? t.archiving : `${t.archiveSelected} (${selected.size})`),
        ),
        visibleSessions.length === 0
          ? h('div', { className: 'ad-hint' }, t.noSessions)
          : visibleSessions.map((session) => h(SessionRow, {
              key: session.sessionId,
              session,
              checked: selected.has(session.sessionId),
              onToggle: toggleSession,
            })),
      );

      const runRecall = async () => {
        setError('');
        try {
          const result = await fetchView(withParams(API.recall, { q: recallQuery.trim() }));
          setRecallResult(result);
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      /** Take the new part of a running session without touching its log. */
      const digestLiveNow = async (sessionId) => {
        setLiveBusy(true);
        setError('');
        setNotice('');
        try {
          const body = typeof sessionId === 'string' && sessionId !== ''
            ? { sessionIds: [sessionId], limit: 1 }
            : { limit: 2 };
          const result = await postJson(API.liveDigest, body);
          if (result?.started === false) {
            setNotice(result.message ?? t.liveNothing);
          } else {
            setNotice(`${t.liveStarted}: ${result?.count ?? 0}`);
            setTab('overview');
            await loadStatus();
          }
          await loadLive();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        } finally {
          setLiveBusy(false);
        }
      };

      /**
       * Run the self-check.
       *
       * `apply: false` is the default and the button says so, because a compaction
       * that can retire facts must be inspectable before it runs. The report is kept
       * on screen either way — that is what makes the next decision possible.
       */
      const forgetOneFact = async (id) => {
        if (!window.confirm(t.confirmForgetFact)) return;
        setError('');
        try {
          await postJson(API.forgetFact, { id });          await loadMemoryLayer();
        } catch (caught) {
          setError(String(caught?.message ?? caught));
        }
      };

      // ── memory: topics / facts / session notes, one surface ──
      const memoryTab = h('div', { className: 'ad-card' },
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, t.tabMemory),
          h('button', {
            type: 'button',
            className: 'ad-btn ad-btn-primary',
            disabled: organizing,
            onClick: runOrganize,
          }, organizing ? t.organizing : t.organize),
          h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: loadMemoryLayer }, t.reload),
        ),
        h('div', { className: 'ad-row ad-seg' },
          ['topics', 'facts', 'memories'].map((view) => h('button', {
            type: 'button',
            key: view,
            className: `ad-seg-item${memoryView === view ? ' ad-seg-on' : ''}`,
            onClick: () => setMemoryView(view),
          }, {
            topics: `${t.tabTopics} (${topicList.length})`,
            facts: `${t.tabFacts} (${factList.length})`,
            memories: `${t.tabMemories} (${memoryList.length})`,
          }[view])),
        ),
        memoryView === 'topics'
          ? h('div', null,
              h('div', { className: 'ad-row' },
                h('input', {
                  className: 'ad-input',
                  type: 'search',
                  placeholder: t.recallPlaceholder,
                  value: recallQuery,
                  onChange: (event) => setRecallQuery(event.target.value),
                  onKeyDown: (event) => { if (event.key === 'Enter') runRecall(); },
                }),
                h('button', { type: 'button', className: 'ad-btn', onClick: runRecall }, t.recallRun),
              ),
              recallResult
                ? h('div', { className: 'ad-item' },
                    h('div', { className: 'ad-item-title' },
                      `${t.recallHits}: ${(recallResult.topics?.length ?? 0) + (recallResult.facts?.length ?? 0)}`),
                    (recallResult.facts ?? []).length === 0
                      ? h('div', { className: 'ad-hint' }, t.recallEmpty)
                      : (recallResult.facts ?? []).map((fact) => h('div', { className: 'ad-session-facts', key: fact.id },
                          h('span', { className: 'ad-tag' }, fact.kind),
                          h('span', { className: 'ad-tag ad-tag-ok' }, `${t.strength} ${fact.strength}`),
                          h('span', null, fact.text),
                        )),
                  )
                : null,
              topicList.length === 0
                ? h('div', { className: 'ad-hint' }, t.topicsEmpty)
                : topicList.map((topic) => h('div', { className: 'ad-item', key: topic.id },
                    h('div', { className: 'ad-item-title' }, topic.label),
                    h('div', { className: 'ad-session-facts' },
                      h('span', { className: 'ad-tag ad-tag-ok' }, `${topic.factIds?.length ?? 0} ${t.topicFacts}`),
                      h('span', { className: 'ad-tag' }, `${t.strength} ${topic.strength}`),
                      (topic.kinds ?? []).map((kind) => h('span', { className: 'ad-tag ad-tag-mute', key: kind }, kind)),
                      h('span', null, relativeDate(topic.updatedAt)),
                    ),
                    h('div', { className: 'ad-pre' }, topic.body ?? ''),
                  )),
            )
          : null,
        memoryView === 'facts'
          ? h('div', null,
              factStats
                ? h('div', { className: 'ad-session-facts' },
                    h('span', { className: 'ad-tag ad-tag-ok' }, `${t.statFacts} ${factStats.live}`),
                    h('span', { className: 'ad-tag ad-tag-mute' }, `${t.invalidated} ${factStats.invalidated}`),
                    (factStats.byKind ? Object.entries(factStats.byKind) : []).map(([kind, count]) =>
                      h('span', { className: 'ad-tag', key: kind }, `${kind} ${count}`)),
                    h('button', {
                      type: 'button',
                      className: 'ad-btn ad-btn-ghost ad-btn-sm',
                      onClick: () => setShowInvalidated((current) => !current),
                    }, showInvalidated ? t.hideInvalidated : `${t.showInvalidated} (${invalidated.length})`),
                  )
                : null,
              factList.length === 0
                ? h('div', { className: 'ad-hint' }, t.factsEmpty)
                : factList.map((fact) => h('div', { className: 'ad-item', key: fact.id },
                    h('div', { className: 'ad-item-body' }, fact.text),
                    h('div', { className: 'ad-session-facts' },
                      h('span', { className: 'ad-tag ad-tag-mute' }, fact.kind),
                      h('span', { className: 'ad-tag ad-tag-ok' }, `${t.strength} ${fact.strength}`),
                      h('span', { className: 'ad-hint' }, `^${fact.id}`),
                      (fact.sources ?? []).slice(0, 5).map((source) => h('span', { className: 'ad-tag', key: source }, shortId(source))),
                      h('button', {
                        type: 'button',
                        className: 'ad-btn ad-btn-ghost ad-btn-danger',
                        onClick: () => forgetOneFact(fact.id),
                      }, t.forgerFact),
                    ),
                  )),
              showInvalidated
                ? h('div', { className: 'ad-subcard' },
                    h('div', { className: 'ad-subcard-title' }, `${t.invalidated} (${invalidated.length})`),
                    invalidated.length === 0
                      ? h('div', { className: 'ad-hint' }, t.invalidatedEmpty)
                      : invalidated.map((fact) => h('div', { className: 'ad-item', key: fact.id },
                          h('div', { className: 'ad-item-body' }, fact.text),
                          h('div', { className: 'ad-session-facts' },
                            h('span', { className: 'ad-tag ad-tag-mute' }, fact.kind),
                            h('span', { className: 'ad-hint' }, `^${fact.id} → ${fact.supersededBy ?? '—'}`),
                            h('span', null, relativeDate(fact.validUntil)),
                          ),
                        )),
                  )
                : null,
            )
          : null,
        memoryView === 'memories'
          ? h('div', null,
              h('div', { className: 'ad-row' },
                h('input', {
                  className: 'ad-input',
                  type: 'search',
                  placeholder: t.search,
                  value: memoryFilter,
                  onChange: (event) => setMemoryFilter(event.target.value),
                }),
              ),
              visibleMemories.length === 0
                ? h('div', { className: 'ad-hint' }, t.memoriesEmpty)
                : visibleMemories.map((entry) => h('div', { className: 'ad-item', key: entry.sessionId },
                    h('div', { className: 'ad-item-title', onClick: () => openMemoryDetail(entry.sessionId) }, entry.title),
                    h('div', { className: 'ad-session-facts' },
                      h('span', null, formatBytes(entry.chars)),
                      h('span', null, relativeDate(entry.digestedAt)),
                      Array.isArray(entry.tags) ? entry.tags.slice(0, 6).map((tag) => h('span', { className: 'ad-tag', key: tag }, tag)) : null,
                      h('span', { className: 'ad-hint' }, `${t.memorySource}: ${shortId(entry.sessionId)}`),
                    ),
                    entry.summary ? h('div', { className: 'ad-item-body' }, entry.summary) : null,
                    openMemory && openMemory.entry && openMemory.entry.sessionId === entry.sessionId
                      ? h('div', { className: 'ad-pre' }, openMemory.text ?? '')
                      : null,
                  )),
            )
          : null,
      );

      const visibleSkills = skillList.filter((entry) => entry.visible).length;
      const skillsTab = h('div', { className: 'ad-card' },
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-card-title', style: { flex: '1 1 auto' } }, `${t.tabSkills} (${skillList.length})`),
          h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: loadSkills }, t.reload),
        ),
        // The catalogue is a per-turn cost, so the tab leads with the number that
        // is actually billed rather than the number of skills that exist.
        h('div', { className: 'ad-stats' },
          h(Stat, { label: t.quotaVisible, value: `${visibleSkills} / ${skillList.length}` }),
        ),
        h('div', { className: 'ad-row' },
          h('div', { className: 'ad-hint', style: { flex: '1 1 auto' } }, t.quotaHint),
          h('button', {
            type: 'button',
            className: 'ad-btn ad-btn-ghost',
            onClick: organizeQuota,
            disabled: quotaBusy,
          }, quotaBusy ? t.quotaBusy : t.quotaTidy),
        ),
        quotaNote ? h('div', { className: 'ad-hint' }, quotaNote) : null,
        skillList.length === 0
          ? h('div', { className: 'ad-hint' }, t.skillsEmpty)
          : skillList.map((entry) => h('div', { className: 'ad-item', key: entry.slug },
              h('div', { className: 'ad-item-title', onClick: () => openSkillDetail(entry.slug) }, entry.title || entry.slug),
              h('div', { className: 'ad-item-body' }, entry.description ?? ''),
              h('div', { className: 'ad-session-facts' },
                // The skill only becomes usable by the agent once it is published
                // into $DSH_HOME/skills. Say so when that did not happen, or the
                // panel would list a skill that nothing else can load.
                entry.mirrorError === 'MIRROR_OCCUPIED'
                  ? h('span', { className: 'ad-tag ad-tag-warn', title: t.mirrorOccupied }, t.mirrorOccupied)
                  : entry.mirrorError
                    ? h('span', { className: 'ad-tag ad-tag-err', title: String(entry.mirrorError) }, t.mirrorFailed)
                    : entry.mirror
                      ? h('span', { className: 'ad-tag ad-tag-ok', title: entry.mirror }, t.mirrorOk)
                      : entry.unmirroredAt
                        // Withdrawn on purpose, not failed: say so, or the row reads
                        // like a publishing bug the user should chase.
                        ? h('span', { className: 'ad-tag', title: relativeDate(entry.unmirroredAt) }, t.quotaHidden)
                        : null,
                Array.isArray(entry.sources) ? entry.sources.slice(0, 5).map((source) => h('span', { className: 'ad-tag', key: source }, shortId(source))) : null,
                h('span', null, relativeDate(entry.updatedAt)),
              ),
              openSkill && openSkill.entry && openSkill.entry.slug === entry.slug
                ? h('div', { className: 'ad-pre' }, openSkill.text ?? '')
                : null,
            )),
      );

      /**
       * Live tab: running sessions and what part of each is already in memory.
       *
       * The whole tab is built around one promise the server keeps — the log is
       * only ever read — so the hint says so plainly and every row shows how far
       * the watermark has advanced instead of a vague "done" badge.
       */
      const liveTab = h('div', { className: 'ad-card' },
        h('div', { className: 'ad-card-title' }, t.tabLive),
        h('div', { className: 'ad-hint' }, t.liveHint),
        h('div', { className: 'ad-stats' },
          h(Stat, { label: t.liveTotal, value: String(liveStats?.total ?? 0) }),
          h(Stat, { label: t.liveCaptured, value: String(liveStats?.capturing ?? 0) }),
          h(Stat, { label: t.livePending, value: String(liveStats?.pending ?? 0) }),
        ),
        h('div', { className: 'ad-toolbar' },
          h('button', {
            type: 'button',
            className: 'ad-btn',
            disabled: liveBusy || (liveStats?.pending ?? 0) === 0,
            onClick: () => digestLiveNow(),
          }, t.liveDigestSome),
          h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: loadLive }, t.reload),
        ),
        liveList.length === 0
          ? h('div', { className: 'ad-hint' }, t.liveEmpty)
          : h('div', { className: 'ad-list' },
            liveList.slice(0, 60).map((session) => h('div', { className: 'ad-session', key: session.sessionId },
              h('div', { className: 'ad-session-main' },
                h('div', { className: 'ad-session-id', title: session.sessionId },
                  session.title ? String(session.title) : shortId(session.sessionId)),
                h('div', { className: 'ad-session-facts' },
                  h('span', { className: session.upToDate ? 'ad-tag ad-tag-ok' : 'ad-tag ad-tag-warn' },
                    session.upToDate ? t.liveUpToDate : `${t.livePending} ${formatBytes(session.pendingBytes)}`),
                  h('span', { className: 'ad-tag ad-tag-ok', title: t.liveHint }, t.liveReadOnly),
                  session.lastSeq > 0 ? h('span', null, `${t.liveSeq} seq ${session.lastSeq}`) : null,
                  session.totalTurns > 0 ? h('span', null, `${session.totalTurns} ${t.liveTurns}`) : null,
                  session.segments > 0 ? h('span', null, `${session.segments}×`) : null,
                  h('span', null, formatBytes(session.bytes)),
                  session.mtimeMs ? h('span', null, relativeDate(new Date(session.mtimeMs).toISOString())) : null,
                  session.pinned ? h('span', { className: 'ad-tag ad-tag-warn' }, t.statePinned) : null,
                ),
              ),
              h('button', {
                type: 'button',
                className: 'ad-btn ad-btn-ghost',
                disabled: liveBusy || session.pinned,
                onClick: () => digestLiveNow(session.sessionId),
              }, t.liveDigestOne),
            )),
          ),
      );

      const RULE_TYPE_LABEL = { preference: t.ruleTypePreference, boundary: t.ruleTypeBoundary, workflow: t.ruleTypeWorkflow, principle: t.ruleTypePrinciple };
      const RULE_STATUS_LABEL = { active: t.ruleStatusActive, candidate: t.ruleStatusCandidate, disabled: t.ruleStatusDisabled };
      const STRENGTH_LABEL = { must: t.ruleStrengthMust, must_not: t.ruleStrengthMustNot, prefer: t.ruleStrengthPrefer, suggest: t.ruleStrengthSuggest };
      const RESOLUTION_LABEL = { prefer_a: t.ruleResolveA, prefer_b: t.ruleResolveB, keep_both: t.ruleResolveBoth, disable_both: t.ruleResolveNone };

      const settingsTab = h('div', { className: 'ad-card' },
        h('div', { className: 'ad-card-title' }, t.settingsTitle),
        h(Switch, {
          checked: autoOn,
          label: t.setAuto,
          hint: t.setAutoHint,
          onChange: (next) => saveSettings({ autoEnabled: next }),
        }),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setInterval),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 5, max: 1440,
            value: settings.autoIntervalMinutes ?? 30,
            onChange: (event) => setDraft({ ...settings, autoIntervalMinutes: Number(event.target.value) || 30 }),
            onBlur: (event) => saveSettings({ autoIntervalMinutes: Number(event.target.value) || 30 }),
          }),
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setMaxPerRun),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 1, max: 20,
            value: settings.autoMaxPerRun ?? 3,
            onChange: (event) => setDraft({ ...settings, autoMaxPerRun: Number(event.target.value) || 3 }),
            onBlur: (event) => saveSettings({ autoMaxPerRun: Number(event.target.value) || 3 }),
          }),
        ),
        h(Switch, {
          checked: settings.autoRetryFailed !== false,
          label: t.setRetry,
          onChange: (next) => saveSettings({ autoRetryFailed: next }),
        }),
        h(Switch, {
          checked: settings.extractSkills !== false,
          label: t.setExtractSkills,
          onChange: (next) => saveSettings({ extractSkills: next }),
        }),
        h(Switch, {
          checked: settings.extractFacts !== false,
          label: t.setExtractFacts,
          hint: t.setExtractFactsHint,
          onChange: (next) => saveSettings({ extractFacts: next }),
        }),
        h(Switch, {
          checked: settings.autoConsolidate !== false,
          label: t.setAutoConsolidate,
          onChange: (next) => saveSettings({ autoConsolidate: next }),
        }),
        // Live capture is opt-in and costs a model call per session: on a machine
        // with hundreds of unarchived sessions, turning it on silently would be
        // an expensive surprise.
        h(Switch, {
          checked: settings.captureLiveSessions === true,
          label: t.setLive,
          hint: t.setLiveHint,
          onChange: (next) => saveSettings({ captureLiveSessions: next }),
        }),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setLiveMax),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 1, max: 20,
            value: settings.liveMaxPerRun ?? 2,
            onChange: (event) => setDraft({ ...settings, liveMaxPerRun: Number(event.target.value) || 1 }),
            onBlur: (event) => saveSettings({ liveMaxPerRun: Number(event.target.value) || 1 }),
          }),
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setLiveSettle),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 10, max: 86400,
            value: settings.liveSettleSeconds ?? 90,
            onChange: (event) => setDraft({ ...settings, liveSettleSeconds: Number(event.target.value) || 90 }),
            onBlur: (event) => saveSettings({ liveSettleSeconds: Number(event.target.value) || 90 }),
          }),
          h('span', { className: 'ad-hint' }, t.setLiveSettleHint),
        ),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setCleanupMode),
          h('select', {
            className: 'ad-select',
            value: settings.cleanupMode ?? 'off',
            onChange: (event) => saveSettings({ cleanupMode: event.target.value }),
          },
            h('option', { value: 'off' }, t.cleanupModeOff),
            h('option', { value: 'logs' }, t.cleanupModeLogs),
            h('option', { value: 'dir' }, t.cleanupModeDir),
            h('option', { value: 'trash' }, t.cleanupModeTrash),
          ),
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setMinAge),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 0, max: 3650,
            value: settings.cleanupMinAgeDays ?? 7,
            onChange: (event) => setDraft({ ...settings, cleanupMinAgeDays: Number(event.target.value) || 0 }),
            onBlur: (event) => saveSettings({ cleanupMinAgeDays: Number(event.target.value) || 0 }),
          }),
        ),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setModel),
          h('select', {
            className: 'ad-input',
            value: `${settings.provider ?? ''}|${settings.model ?? ''}`,
            disabled: !modelCatalog || !modelCatalog.available,
            onChange: (event) => {
              const [provider, model] = String(event.target.value).split('|');
              saveSettings({ provider: provider ?? '', model: model ?? '' });
            },
          },
            h('option', { value: '|' }, t.modelAuto),
            ...((modelCatalog?.groups ?? []).map((group) => h('optgroup', { label: group.name },
              ...group.models.map((model) => h('option', {
                key: `${group.id}|${model.id}`,
                value: `${group.id}|${model.id}`,
              }, model.name)),
            ))),
          ),
        ),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint' },
            !modelCatalog || !modelCatalog.available
              ? t.modelUnavailable
              : (modelCatalog.failures ?? []).length > 0
                ? `${t.modelFailed} ${modelCatalog.failures.map((row) => row.name || row.id).join('、')}`
                : ''),
        ),
        h('div', { className: 'ad-row' },
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setMaxChars),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 2000, max: 120000, step: 1000,
            value: settings.maxSourceChars ?? 14000,
            onChange: (event) => setDraft({ ...settings, maxSourceChars: Number(event.target.value) || 14000 }),
            onBlur: (event) => saveSettings({ maxSourceChars: Number(event.target.value) || 14000 }),
          }),
          h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.setMaxTokens),
          h('input', {
            className: 'ad-input ad-input-num',
            type: 'number', min: 400, max: 16000, step: 100,
            value: settings.maxTokens ?? 2400,
            onChange: (event) => setDraft({ ...settings, maxTokens: Number(event.target.value) || 2400 }),
            onBlur: (event) => saveSettings({ maxTokens: Number(event.target.value) || 2400 }),
          }),
        ),
        h('div', { className: 'ad-hint' }, t.llmHint),
        h('details', { className: 'ad-fold' },
          h('summary', { className: 'ad-fold-head' }, t.acTitle),
          h('div', { className: 'ad-fold-body' },
            h(Switch, {
              checked: settings.autocommitEnabled === true,
              label: t.acEnable,
              hint: t.acEnableHint,
              onChange: (next) => { saveSettings({ autocommitEnabled: next }).then(loadAutocommit); },
            }),
            h(Switch, {
              checked: settings.autocommitDryRun === true,
              label: t.acDryRun,
              hint: t.acDryRunHint,
              onChange: (next) => { saveSettings({ autocommitDryRun: next }); },
            }),
            h(Switch, {
              checked: settings.autocommitMessageLlm !== false,
              label: t.acLlm,
              hint: t.acLlmHint,
              onChange: (next) => { saveSettings({ autocommitMessageLlm: next }); },
            }),
            h('div', { className: 'ad-row' },
              h('span', { className: 'ad-hint', style: { flex: '0 0 auto' } }, t.acTick),
              h('input', {
                className: 'ad-input ad-input-num',
                type: 'number', min: 10, max: 3600,
                value: settings.autocommitTickSeconds ?? 30,
                onChange: (event) => setDraft({ ...settings, autocommitTickSeconds: Number(event.target.value) || 30 }),
                onBlur: (event) => saveSettings({ autocommitTickSeconds: Number(event.target.value) || 30 }),
              }),
            ),
            ...((autocommit?.projects ?? []).length === 0
              ? [h('div', { className: 'ad-hint' }, t.acEmpty)]
              : (autocommit?.projects ?? []).map((row) => h('div', { key: row.repoRoot, className: 'ad-subcard' },
                  h('div', { className: 'ad-subcard-title' }, row.name || row.repoRoot),
                  h('div', { className: 'ad-hint' }, row.repoRoot),
                  row.state?.lastReason
                    ? h('div', { className: 'ad-hint' }, `${t.acReason}: ${row.state.lastReason}`)
                    : null,
                  row.state?.lastMessage
                    ? h('div', { className: 'ad-hint' }, `${t.acLast}: ${String(row.state.lastMessage).split(String.fromCharCode(10))[0]}`)
                    : null,
                ))),
            h('div', { className: 'ad-row' },
              h('button', {
                type: 'button',
                className: 'ad-btn',
                disabled: autocommitBusy,
                onClick: () => runAutocommit('tick'),
              }, autocommitBusy ? t.acWorking : t.acCheck),
              h('button', {
                type: 'button',
                className: 'ad-btn ad-btn-ghost',
                disabled: autocommitBusy,
                onClick: () => runAutocommit('commit'),
              }, t.acCommit),
            ),
            autocommitNote ? h('div', { className: 'ad-hint' }, autocommitNote) : null,
          ),
        ),
        // Maintenance lives here rather than in tabs of its own. Both the one-click
        // tidy and the rule centre are things you touch rarely; folding them into
        // collapsed sections keeps the tab bar short without losing the machinery.
        h('details', { className: 'ad-fold' },
          h('summary', { className: 'ad-fold-head' }, t.tabMaintain),
          h('div', { className: 'ad-fold-body' },
            h('div', { className: 'ad-hint' }, t.selfCheckHint),
            h('div', { className: 'ad-stats' },
              h(Stat, { label: t.tabFacts, value: String(factStats?.live ?? status?.counts?.facts ?? 0) }),
              h(Stat, { label: t.tabTopics, value: String(topicList.length) }),
              h(Stat, { label: t.tabSkills, value: String(skillList.length) }),
            ),
            // Folding duplicate skills rewrites the skill catalogue, so it stays an
            // explicit opt-in rather than something the default tidy does.
            h('label', { className: 'ad-check-row' },
              h('input', {
                type: 'checkbox',
                className: 'ad-check',
                checked: mergeSkillsOn,
                onChange: (event) => setMergeSkillsOn(event.target.checked === true),
              }),
              h('span', null, t.selfCheckMergeSkills),
            ),
            checkReport
              ? h('div', { className: 'ad-subcard' },
                  h('div', { className: 'ad-subcard-title' }, t.organizeDone),
                  h('div', { className: 'ad-session-facts' },
                    // `before`/`after` come from the health reader, so `facts` is an
                    // object ({live, invalidated, topics, byKind}) — print the live count,
                    // never the object itself.
                    h('span', { className: 'ad-tag ad-tag-ok' }, `${t.tabFacts}: ${checkReport.before?.facts?.live ?? checkReport.before?.facts ?? 0} → ${checkReport.after?.facts?.live ?? checkReport.after?.facts ?? 0}`),
                    h('span', null, `${t.tabMemories}: ${checkReport.before?.memories ?? 0} → ${checkReport.after?.memories ?? 0}`),
                    h('span', null, `${t.selfCheckStale} ${checkReport.retiredFacts ?? 0}`),
                  ),
                )
              : null,
          ),
        ),
        h('details', { className: 'ad-fold' },
          h('summary', { className: 'ad-fold-head' }, `${t.tabRules}${ruleConflicts.length > 0 ? ` (${ruleConflicts.length})` : ''}`),
          h('div', { className: 'ad-fold-body' },
            h('div', { className: 'ad-hint' }, t.rulesHint),
            h('div', { className: 'ad-stats' },
              h(Stat, { label: t.ruleStatActive, value: String(ruleList.filter((r) => r.status === 'active').length) }),
              h(Stat, { label: t.ruleStatCandidate, value: String(ruleList.filter((r) => r.status === 'candidate').length) }),
              h(Stat, { label: t.ruleStatConflicts, value: String(ruleConflicts.length) }),
            ),
            h('div', { className: 'ad-toolbar' },
              h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', disabled: rulesLoading, onClick: loadRules }, t.ruleReload),
              ruleBusy ? h('span', { className: 'ad-hint' }, t.ruleWorking) : null,
            ),
            ruleConflicts.length > 0
              ? h('div', { className: 'ad-rule-conflicts' }, ruleConflicts.map((conflict) => h('div', { key: conflict.key, className: 'ad-rule-conflict' },
                h('div', { className: 'ad-rule-conflict-head' },
                  h('strong', null, t.ruleConflictTitle),
                  h('span', { className: 'ad-hint' }, conflict.resolution && conflict.resolution !== 'unresolved'
                    ? `${t.ruleConflictDecided}: ${RESOLUTION_LABEL[conflict.resolution] ?? conflict.resolution}`
                    : t.ruleConflictOpen),
                ),
                h('div', { className: 'ad-rule-conflict-pair' },
                  h('div', { className: 'ad-rule-side' },
                    h('span', { className: 'ad-rule-side-tag' }, t.ruleSideA),
                    h('span', null, String(conflict.a?.text ?? conflict.a?.action ?? conflict.a?.id ?? '')),
                  ),
                  h('div', { className: 'ad-rule-side' },
                    h('span', { className: 'ad-rule-side-tag' }, t.ruleSideB),
                    h('span', null, String(conflict.b?.text ?? conflict.b?.action ?? conflict.b?.id ?? '')),
                  ),
                ),
                h('div', { className: 'ad-toolbar' },
                  ['prefer_a', 'prefer_b', 'keep_both', 'disable_both'].map((resolution) => h('button', {
                    type: 'button',
                    key: resolution,
                    className: 'ad-btn ad-btn-ghost ad-btn-sm',
                    disabled: Boolean(ruleBusy),
                    onClick: () => ruleAction({ action: 'resolve', key: conflict.key, resolution }, `resolve:${resolution}`),
                  }, RESOLUTION_LABEL[resolution])),
                ),
                h('div', { className: 'ad-hint' }, t.ruleConflictNote),
              )))
              : null,
            ruleList.length === 0
              ? h('div', { className: 'ad-hint' }, rulesLoading ? '…' : t.rulesEmpty)
              : h('div', { className: 'ad-rule-list' }, ruleList.map((rule) => h('div', { key: rule.id, className: 'ad-rule-row' },
                h('div', { className: 'ad-rule-row-head' },
                  h('span', { className: `ad-rule-pill ad-rule-pill-${rule.status ?? 'candidate'}` }, RULE_STATUS_LABEL[rule.status] ?? rule.status),
                  h('span', { className: 'ad-rule-type' }, RULE_TYPE_LABEL[rule.type] ?? rule.type ?? ''),
                  h('span', { className: 'ad-rule-strength' }, STRENGTH_LABEL[rule.strength] ?? rule.strength ?? ''),
                  h('span', { className: 'ad-rule-text' }, String(rule.text ?? rule.action ?? rule.id)),
                ),
                rule.reason ? h('div', { className: 'ad-hint' }, String(rule.reason)) : null,
                h('div', { className: 'ad-toolbar' },
                  rule.status === 'candidate'
                    ? h('button', {
                      type: 'button',
                      className: 'ad-btn ad-btn-ghost ad-btn-sm',
                      disabled: Boolean(ruleBusy),
                      onClick: () => ruleAction({ action: 'approve', id: rule.id }, `approve:${rule.id}`),
                    }, t.ruleApprove)
                    : null,
                  rule.status === 'active'
                    ? h('button', {
                      type: 'button',
                      className: 'ad-btn ad-btn-ghost ad-btn-sm',
                      disabled: Boolean(ruleBusy),
                      onClick: () => ruleAction({ action: 'withdraw', id: rule.id }, `withdraw:${rule.id}`),
                    }, t.ruleWithdraw)
                    : null,
                ),
              ))),
          ),
        ),
      );

      return h('div', { className: 'ad-view', 'data-dsh-plugin': PANEL_ID },
        h('style', null, CSS + spaceCssConst + viewCssConst + ruleCssConst + foldCssConst),
        h('div', { className: 'ad-head' },
          h('div', { className: 'ad-title-row' },
            h('div', { className: 'ad-title' }, t.title),
            h('button', { type: 'button', className: 'ad-btn ad-btn-ghost', onClick: loadStatus }, t.reload),
          ),
          h('div', { className: 'ad-sub' }, t.subtitle),
        ),
        h('div', { className: 'ad-tabs' },
          ['overview', 'sessions', 'memory', 'live', 'skills', 'settings'].map((key) => h('button', {
            type: 'button',
            key,
            className: `ad-tab${tab === key ? ' ad-tab-on' : ''}`,
            onClick: () => setTab(key),
          }, {
            overview: t.tabOverview,
            sessions: `${t.tabSessions}${sessionList.length > 0 ? ` (${sessionList.length})` : ''}`,
            live: `${t.tabLive}${(liveStats?.pending ?? 0) > 0 ? ` (${liveStats.pending})` : ''}`,
            memory: `${t.tabMemory}${topicList.length + factList.length > 0 ? ` (${topicList.length + factList.length})` : ''}`,
            skills: `${t.tabSkills}${skillList.length > 0 ? ` (${skillList.length})` : ''}`,
            settings: t.tabSettings,
          }[key])),
        ),
        error !== '' ? h('div', { className: 'ad-msg ad-msg-err' }, error) : null,
        notice !== '' ? h('div', { className: 'ad-msg ad-msg-ok' }, notice) : null,
        loading ? h('div', { className: 'ad-hint' }, t.loading) : null,
        tab === 'overview' ? overview : null,
        tab === 'sessions' ? sessionsTab : null,
        tab === 'memory' ? memoryTab : null,
        tab === 'live' ? liveTab : null,
        tab === 'skills' ? skillsTab : null,
        tab === 'settings' ? settingsTab : null,
      );
    }

    return {
      inject: ['slots'],
      /** Map geometry, exposed so tests run the real arithmetic. */
      fitZoomFor,
      /** 3D map geometry, exposed for the same reason. */
      projectPoint,
      suppressOverlaps,
      /** Timeline and wall shaping. */
      timelineGranularity,
      bucketFacts,
      groupTopics,
      apply(ctx) {
        const disposers = [];
        disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: PANEL_ORDER,
          label: () => t.entry,
        }, PanelIcon)));
        disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
        }, PanelPage)));

        ctx.effect(() => () => {
          for (const dispose of disposers.splice(0)) {
            try { dispose(); } catch { /* already released */ }
          }
        }, `${NS}: panel registrations`);
      },
    };
  },
});
