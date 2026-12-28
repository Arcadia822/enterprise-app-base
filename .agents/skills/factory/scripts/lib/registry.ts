import type {
  CommandSpec,
  FieldSpec,
  ObjectSpec,
  VerbSpec,
} from './types.ts';

export const CAPABILITY_LABEL: Record<string, string> = {
  task: 'Task（权威协调记录）',
  runtime: 'Runtime（agent 运行支撑）',
  channel: 'Channel（通到人或群的通道）',
  repository: 'Repository（仓库与改动事实）',
  compute: 'Compute（VM / 工作树资源）',
};

const field = (name: string, type: FieldSpec['type'], extra: Partial<FieldSpec> = {}): FieldSpec => ({
  name,
  type,
  ...extra,
});

const str = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => field(name, 'string', extra);
const strs = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => field(name, 'string[]', extra);
const obj = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => field(name, 'object', extra);
const bool = (name: string, extra: Partial<FieldSpec> = {}): FieldSpec => field(name, 'boolean', extra);

const KEY: FieldSpec = str('key', { required: true, desc: 'Task 键，如 TACO-54' });
const POS_KEY = [{ field: 'key', label: 'KEY' }];

const CHANGE_FACT: FieldSpec = str('change', { required: true, desc: 'change 标识，如 PR URL 或 owner/repo#12' });
const POS_CHANGE = [{ field: 'change', label: 'CHANGE' }];

const RUN_ID: FieldSpec = str('id', {
  required: true,
  pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$',
  desc: '稳定 run id；重试必须复用同一个值',
});
const RUN_FIELDS: FieldSpec[] = [RUN_ID, str('target', { desc: '运行所在 target（provider 需要时必填）' })];
const POS_RUN = [{ field: 'id', label: 'RUN' }];

const PROGRESS: FieldSpec = obj('progress', {
  required: true,
  desc: 'Progress 块；覆盖 ## factory 块，人不写正文不受影响。phase 等旧字段已退役（写入即报 progress_field_retired）',
  example: '{"runs":[{"service":"delivery","address":{"provider":"tern","target":"host-c1","id":"run-1"}}]}',
  objectFields: [
    obj('runs', { desc: '运行记录列表；每次派发追加一条，不改写历史' }),
    strs('prs'),
    strs('request_ids'),
    str('note'),
  ],
});

const HANDOFF: FieldSpec = obj('handoff', {
  required: true,
  desc: '交接记录：问题、选项、默认动作、计票范围、批准范围',
  example:
    '{"question":"M1 是否可以开始落地？","from":["owner","pm"],"complete":"any","approve_from":["owner"]}',
  objectFields: [
    str('question', { required: true }),
    strs('options'),
    str('default'),
    strs('from', { required: true }),
    str('complete', { required: true, pattern: '^(any|all|quorum:[1-9][0-9]*)$' }),
    strs('approve_from'),
    str('sla', { pattern: '^[0-9]+[smhd]$' }),
    str('on_timeout', { enum: ['escalate'] , desc: '批准类 ask 只允许 escalate'}),
    str('evidence'),
  ],
});

const REQUEST: FieldSpec = obj('request', {
  required: true,
  desc: '结构化控制请求，写入真实 Task 评论（received ≠ applied）',
  example: '{"kind":"pause","body":"暂停 M1 后续推进"}',
  objectFields: [
    str('kind', { required: true }),
    str('body'),
    obj('payload'),
    str('request_id'),
  ],
});

/**
 * The task provider's own filter object (Linear: IssueFilter), forwarded as-is.
 * It is not a factory DSL: there is no field whitelist and no display-name
 * resolution, and it is always ANDed with the configured scope (the required
 * team plus the optional project), so it can narrow that scope but never
 * replace it.
 */
const FILTER: FieldSpec = obj('filter', {
  desc: 'provider 原生筛选对象（Linear IssueFilter）；组合键只有 and/or（都是对象数组），其余字段原样透传；与配置的 team（及可选 project）做 AND，只收窄不放宽',
  example: '{"labels":{"name":{"eq":"M1"}}}',
});

export const TOP_COMMANDS: CommandSpec[] = [
  {
    command: 'init',
    summary: '把完整 YAML（或 --scaffold 自动生成的骨架）写成 .factory/factory.yaml（+ standing-orders.md）；仅配置阶段，不声称远端就绪',
    usage: 'factory-cli init (--from <YAML-file> | --scaffold [--with <providers>] [--input <confirmed-facts-JSON>]) [--server-bundle] [--replace] [--dry-run] [--json] [--project <repo>]',
    notes: ['--with 接受 github,linear,tern,tmux,amg（tern 与 tmux 二选一）；--input 支持 task / tern / tmux / amg 及可选 secrets ("1password"|"dotenv"|对象) / model_policy / deployment ("split-server"|对象)。'],
    examples: [
      'bun skills/factory/scripts/factory-cli.ts --project . init --from factory.yaml --dry-run --json',
      'bun skills/factory/scripts/factory-cli.ts --project . init --scaffold --with github,tern,amg --dry-run --json',
      'bun skills/factory/scripts/factory-cli.ts --project . init --from factory.yaml',
      'bun skills/factory/scripts/factory-cli.ts --project . init --from factory.yaml --replace',
    ],
  },
  {
    command: 'doctor',
    summary: '静态校验配置与绑定；--live 实际调用每个 adapter check 并读每个 service 的采纳状态；区分 config_valid / live_ready / services_live',
    usage: 'factory-cli doctor [--live] [--json] [--project <repo>]',
    examples: [
      'bun skills/factory/scripts/factory-cli.ts doctor --project .',
      'bun skills/factory/scripts/factory-cli.ts doctor --project . --live --json',
    ],
  },
  {
    command: 'status',
    summary: '只读现状：从 task provider 读队列与进度，从 repository provider 读已知 PR 事实（开放 PR 不等于已 merge）',
    usage: 'factory-cli status [--milestone <milestone-uuid>] [--filter <IssueFilter-JSON>] [--json] [--project <repo>]',
    examples: [
      'bun skills/factory/scripts/factory-cli.ts status --project .',
      'bun skills/factory/scripts/factory-cli.ts status --project . --milestone <milestone-uuid> --json',
      'bun skills/factory/scripts/factory-cli.ts status --project . --filter \'{"labels":{"name":{"eq":"M1"}}}\' --json',
    ],
  },
  {
    command: 'context',
    summary: '打印解析后的配置、命令入口与所需环境变量名（只列变量名，不输出值）',
    usage: 'factory-cli context [--json] [--project <repo>]',
    examples: ['bun skills/factory/scripts/factory-cli.ts context --project . --json'],
  },
  {
    command: 'migrate',
    summary: '把旧 workflow provider 配置与项目 workflow 元数据迁移到原生模型（默认 dry-run）',
    usage: 'factory-cli --project <repo> migrate [--from <factory.yaml>] [--apply] [--json]',
    notes: [
      '删 bind.workflow；把 services.*.workflows[].ref 归一为裸 id；删只服务 workflow 的 integrations 段。',
      '项目 .factory/workflows/*.md 补齐 id/title/when/version/requires/forbids/files/tools，base 归一为裸 id。',
      'tern 的 install_roots 由 pstack 改 factory（值按旧 skills 根派生），缺 skill_dirs 时补上；不改 targets。',
      '只改配置与 workflow 文件：在途 run 的 ExecutionInput 冻结，不重启、不改写。',
      '默认 dry-run；只有 --apply 才写盘。',
    ],
    examples: [
      'bun skills/factory/scripts/factory-cli.ts --project . migrate --json',
      'bun skills/factory/scripts/factory-cli.ts --project . migrate --apply --json',
    ],
  },
  {
    command: 'help',
    summary: '列出命令与对象动词（--help 等价）',
    usage: 'factory-cli help [<object> [<verb>]]',
    examples: [
      'bun skills/factory/scripts/factory-cli.ts help',
      'bun skills/factory/scripts/factory-cli.ts help task',
      'bun skills/factory/scripts/factory-cli.ts task create --help',
    ],
  },
];

export const OBJECTS: ObjectSpec[] = [
  {
    object: 'service',
    capability: undefined,   // core-handled object; never adapter-bound
    summary: '项目里一个可运行的资源：接哪些任务、用哪些 workflow、怎么运行',
    verbs: [
      { verb: 'list', summary: '列出全部 service', readOnly: true, fields: [], examples: ['factory-cli service list --json'] },
      {
        verb: 'show',
        summary: '读一个 service 的完整定义',
        readOnly: true,
        fields: [str('name', { required: true, desc: 'service 名' })],
        positional: [{ field: 'name', label: 'SERVICE' }],
        examples: ['factory-cli service show delivery --json'],
      },
      {
        verb: 'plan',
        summary: '本轮权威计划：workflow、宿主地址、worker target / 阶段模型 / handoff policy、service_version、mode',
        readOnly: true,
        fields: [
          str('name', { required: true, desc: 'service 名' }),
          bool('once', { desc: '本轮在当前会话推进（mode: turn）' }),
        ],
        positional: [{ field: 'name', label: 'SERVICE' }],
        notes: ['host.target 使用 run.host_target（省略时用 run.target）；worker.target 保持 run.target。worker.handoff_policy 按 service > 项目默认 > direct 解析，派发方在计算 execution_digest 前写入 ExecutionInput。'],
        examples: ['factory-cli service plan delivery --json', 'factory-cli service plan delivery --once --json'],
      },
      {
        verb: 'owner',
        summary: '一个任务当前归属哪个 service（intake、include、在途运行）',
        readOnly: true,
        fields: [
          str('name', { required: true, desc: '发起判定的 service 名' }),
          KEY,
        ],
        positional: [{ field: 'name', label: 'SERVICE' }, POS_KEY[0]],
        examples: ['factory-cli service owner delivery --input \'{"key":"TACO-81"}\' --json'],
      },
      {
        verb: 'claimable',
        summary: '列出某 service 视角下可认领与他处已认领的任务',
        readOnly: true,
        fields: [str('name', { required: true, desc: 'service 名' })],
        positional: [{ field: 'name', label: 'SERVICE' }],
        examples: ['factory-cli service claimable delivery --json'],
      },
      {
        verb: 'start',
        summary: '组装 HostInput 经 runtime start 启动或复用宿主',
        fields: [str('name', { required: true, desc: 'service 名' })],
        positional: [{ field: 'name', label: 'SERVICE' }],
        notes: [
          '可选 --input \'{"placement":{...}}\' 随 HostInput 原样交给 runtime provider：远端 target 必须显式给出父 block/tab 坐标或 session，provider 不猜父位置也不自动降级到独立 session；省略时沿用 provider 原有规则。',
          'placement 的字段与校验属于 provider（tern 见 integrations/tern/README.md）；核心不改写它，也不把它算进 execution_digest（宿主 digest 只投影 host）。',
          '宿主地址与 cwd 来自 run.host_target（省略时用 run.target）及该 target 的 root；worker 始终使用 run.target。',
          '未绑定 bind.runtime 时 exit 2 capability_not_bound；原生执行不走宿主，无需 service start。',
        ],
        examples: [
          'factory-cli service start delivery --json',
          'factory-cli service start delivery --input \'{"placement":{"kind":"session"}}\' --json',
        ],
      },
      {
        verb: 'stop',
        summary: '向该 service 的 control_task 提交 stop 控制请求',
        fields: [str('name', { required: true, desc: 'service 名' })],
        positional: [{ field: 'name', label: 'SERVICE' }],
        examples: ['factory-cli service stop delivery --json'],
      },
    ],
  },
  {
    object: 'task',
    capability: 'task',
    summary: '要交付的结果和它的状态；协调的权威记录',
    verbs: [
      {
        verb: 'get',
        summary: '读一个 Task 及其进度块',
        readOnly: true,
        positional: POS_KEY,
        fields: [KEY],
        examples: ['factory-cli task get TACO-54 --json'],
      },
      {
        verb: 'list',
        summary: '列出 Task',
        readOnly: true,
        fields: [
          field('kind', 'enum', {
            enum: ['tasks', 'milestones'],
            default: 'tasks',
            desc: 'kind:"milestones" 只读列出 scope 项目下的里程碑（id / name / status / target_date …），不列 issue',
          }),
          str('milestone', {
            desc: '只列该 milestone 下的 Task；一律用服务端 uuid，显示名会被 milestone_not_id 拒绝',
          }),
          field('state', 'enum', {
            enum: ['queued', 'running', 'handoff', 'done'],
            desc: '只列映射到该语义位的 Task',
          }),
          field('page_size', 'number', { desc: '每页大小 1..250（默认 100）；分页由 provider 翻完，不静默截断' }),
          FILTER,
        ],
        examples: [
          'factory-cli task list --json',
          'factory-cli task list --input \'{"kind":"milestones"}\' --json',
          'factory-cli task list --input \'{"milestone":"<milestone-uuid>"}\' --json',
          'factory-cli task list --input \'{"filter":{"labels":{"name":{"eq":"M1"}},"priority":{"lte":2}}}\' --json',
        ],
      },
      {
        verb: 'create',
        summary: '建一个 Task（建之前先 correlate 查重）',
        fields: [
          str('title', { required: true }),
          str('body', { desc: '正文：文件路径或文本' }),
          str('ref', { desc: '外部引用，用于确定性查重' }),
          str('milestone', {
            desc: '建到该 milestone 下（服务端 uuid，可选）；显示名会被 milestone_not_id 拒绝',
          }),
        ],
        examples: [
          'factory-cli task create --input \'{"title":"修复超时","ref":"feishu:om_123"}\' --json',
          'factory-cli task create --input \'{"title":"拆分项","milestone":"<milestone-uuid>"}\' --json',
        ],
      },
      {
        verb: 'correlate',
        summary: '给出候选 Task（语义判断留给 Agent）',
        readOnly: true,
        fields: [str('query'), str('ref')],
        requireAnyOf: [['query', 'ref']],
        examples: ['factory-cli task correlate --query "登录超时" --json'],
      },
      {
        verb: 'ready',
        summary: '列出可开工的 Task（依赖已满足）',
        readOnly: true,
        fields: [str('milestone', { desc: '只判定该 milestone（服务端 uuid）下的 Task' }), FILTER],
        examples: [
          'factory-cli task ready --json',
          'factory-cli task ready --input \'{"filter":{"labels":{"name":{"eq":"M1"}}}}\' --json',
        ],
      },
      {
        verb: 'states',
        summary: '读 provider 的状态集合',
        readOnly: true,
        examples: ['factory-cli task states --json'],
      },
      {
        verb: 'state-set',
        summary: '把 Task 切到 queued|running|handoff|done 四个语义位之一',
        positional: POS_KEY,
        fields: [
          KEY,
          field('state', 'enum', { required: true, enum: ['queued', 'running', 'handoff', 'done'] }),
        ],
        examples: ['factory-cli task state-set TACO-54 --state running --json'],
      },
      {
        verb: 'progress-get',
        summary: '读 ## factory 进度块',
        readOnly: true,
        positional: POS_KEY,
        fields: [KEY],
        examples: ['factory-cli task progress-get TACO-54 --json'],
      },
      {
        verb: 'progress-set',
        summary: '整段重写 ## factory 进度块（标题以上的人写正文不动）',
        positional: POS_KEY,
        fields: [KEY, PROGRESS],
        examples: [
          'factory-cli task progress-set TACO-54 --input \'{"key":"TACO-54","progress":{"runs":[{"service":"delivery","address":{...}}]}}\' --json',
        ],
      },
      {
        verb: 'handoff-get',
        summary: '读交接评论',
        readOnly: true,
        positional: POS_KEY,
        fields: [KEY],
        examples: ['factory-cli task handoff-get TACO-54 --json'],
      },
      {
        verb: 'handoff-record',
        summary: '持久记录一次交接（先记录，再发消息）',
        positional: POS_KEY,
        fields: [KEY, HANDOFF],
        examples: [
          'factory-cli task handoff-record TACO-54 --input \'{"key":"TACO-54","handoff":{"question":"能否开始？","from":["owner"],"complete":"any"}}\' --json',
        ],
      },
      {
        verb: 'request',
        summary: '在真实 Task 评论里写入一条结构化控制请求',
        positional: POS_KEY,
        fields: [KEY, REQUEST],
        examples: [
          'factory-cli task request TACO-54 --input \'{"key":"TACO-54","request":{"kind":"pause"}}\' --json',
        ],
      },
      {
        verb: 'requests',
        summary: '读回控制请求及真实 author id（供身份验证）',
        readOnly: true,
        positional: POS_KEY,
        fields: [KEY],
        examples: ['factory-cli task requests TACO-54 --json'],
      },
    ],
  },
  {
    object: 'runtime',
    capability: 'runtime',
    summary: 'Agent 运行支撑：经 runtime start 派发 ExecutionInput 或启动宿主',
    verbs: [
      {
        verb: 'start',
        summary: '一次性机械触发一次运行（不调度、不等待、不重试）；运行自身的时限由 provider 内部决定',
        fields: [
          str('stage', { desc: '本次 workflow 阶段；agent.model_by_stage 命中时覆盖 agent.model' }),
          bool('interactive', { desc: '可接手的交互会话；true 要求 runtime 声明 interactive_session，省略时沿用 provider 默认' }),
          obj('agent', {
            desc: '执行者配置；model_by_stage 为阶段名到非空模型名的映射',
            objectFields: [obj('model_by_stage', { desc: '阶段模型映射；未命中的阶段回落 agent.model' })],
          }),
          field('handoff_policy', 'enum', { enum: ['direct', 'coordinator'], desc: '交付路由；派发前从 service plan 或项目默认解析并计入 execution_digest' }),
        ],
        checks: [
          (input) => {
            const agent = input.agent;
            if (typeof agent !== 'object' || agent === null || Array.isArray(agent)) return null;
            const mapping = (agent as Record<string, unknown>).model_by_stage;
            if (typeof mapping !== 'object' || mapping === null || Array.isArray(mapping)) return null;
            return Object.entries(mapping).some(([stage, model]) => stage.trim() === '' || typeof model !== 'string' || model.trim() === '')
              ? 'agent.model_by_stage 的阶段名与模型名必须是非空字符串'
              : null;
          },
        ],
        notes: [
          '--input 的 JSON 是完整 ExecutionInput 或 HostInput（契约 §5.3 / §5.5）；除上述选项外的字段继续由 provider 校验与接收。',
          'interactive 显式值优先于 provider options.development.interactive；实际为 true 时，在调用 adapter 前核对 capabilities.runtime 包含 interactive_session。',
          'handoff_policy 由调用方在计算 execution_digest 前固定：显式输入 > 实际声明的 service.run.handoff_policy > 项目 handoff_policy.default > direct；CLI 不改写已固定的输入或摘要。',
        ],
        examples: [
          'factory-cli runtime start --input \'{"run":{...},...}\' --json',
        ],
      },
      {
        verb: 'status',
        summary: '读一次运行状态',
        readOnly: true,
        positional: POS_RUN,
        fields: RUN_FIELDS,
        examples: ['factory-cli runtime status run-1 --json'],
      },
      {
        verb: 'result',
        summary: '读一次运行报告',
        readOnly: true,
        positional: POS_RUN,
        fields: RUN_FIELDS,
        examples: ['factory-cli runtime result run-1 --json'],
      },
      {
        verb: 'cancel',
        summary: '取消一次运行',
        positional: POS_RUN,
        fields: RUN_FIELDS,
        examples: ['factory-cli runtime cancel run-1 --json'],
      },
      {
        verb: 'release',
        summary: '交回已完成运行占用的 pane（关闭块并释放 claim，不改运行结论）',
        positional: POS_RUN,
        fields: RUN_FIELDS,
        examples: ['factory-cli runtime release run-1 --json'],
      },
    ],
  },
  {
    object: 'channel',
    capability: 'channel',
    summary: '通向人或群的通道，只有 listen / notify / ask 三种交互',
    verbs: [
      {
        verb: 'listen',
        summary: '拉新消息（分诊是 Agent 的事）',
        readOnly: true,
        fields: [
          str('channel', { required: true }),
          str('since', { desc: 'provider 本地分页 token' }),
        ],
        examples: ['factory-cli channel listen --channel taco-room --since TOKEN --json'],
      },
      {
        verb: 'notify',
        summary: '广播一条消息，不等回复',
        fields: [
          str('channel', { required: true }),
          str('task', { required: true }),
          str('event', { required: true }),
          str('message', { desc: '渲染好的通知正文；text 格式必填，卡片格式作为正文' }),
          str('format', { enum: ['text', 'card'], desc: 'text 保持纯文本路径；card 渲染 Feishu Schema 2.0 卡片；带 card 时默认 card' }),
          str('title', { desc: '卡片标题；缺省用 task / event' }),
          obj('card', { desc: '语义卡片规格（summary/epics/other_tasks/body/blockers/handoff/tasks/...）；由 channel provider 渲染并校验预算，核心不解释' }),
          str('text', { desc: 'provider 直连调用时的纯文本别名' }),
          str('event_id', { desc: 'channel_mode=bot_channel 时被回答的入站事件 id；text 通知必填' }),
          str('id', { desc: '稳定请求 id；缺省由 CLI operation_key 或输入派生' }),
          str('reply_to', { pattern: '^om_[A-Za-z0-9]+$', desc: '回复的原消息 id，必须属于配置群' }),
          str('message_id', { pattern: '^om_[A-Za-z0-9]+$', desc: '原地更新已发送交互卡片的目标平台消息 id（amg_send mode: update）' }),
          str('transport', { enum: ['amg_send', 'thread'], desc: '卡片投递方式：amg_send（Schema 2.0 卡片直发/回复）或 thread（默认线程 lane）' }),
        ],
        notes: [
          'channel_mode=bot_channel（缺省）时 text 通知必须带 event_id（被回答的入站事件）；没有 event_id 报 channel_reply_required，不会静默回退到线程',
        ],
        examples: ['factory-cli channel notify --channel taco-room --task TACO-54 --event delivered --event-id evt_abc123 --json'],
      },
      {
        verb: 'ask',
        summary: '发/读/关一次 ask：计数与批准是两件事，CLI 不代批',
        fields: [
          field('op', 'enum', { enum: ['send', 'get', 'close'], default: 'send', desc: '默认 send' }),
          str('ask_id', { required: true, when: { field: 'op', in: ['get', 'close'] }, desc: 'get/close 定位；send 可显式给稳定 id' }),
          str('channel', { required: true, when: { field: 'op', in: ['send'] } }),
          str('task', { required: true, when: { field: 'op', in: ['send'] } }),
          str('question', { required: true, when: { field: 'op', in: ['send'] } }),
          strs('options', { required: true, flag: 'option', when: { field: 'op', in: ['send'] } }),
          str('default', { when: { field: 'op', in: ['send'] } }),
          strs('from', { required: true, when: { field: 'op', in: ['send'] } }),
          str('complete', {
            required: true,
            pattern: '^(any|all|quorum:[1-9][0-9]*)$',
            when: { field: 'op', in: ['send'] },
          }),
          strs('approve_from', { when: { field: 'op', in: ['send'] } }),
          str('on_timeout', { enum: ['escalate'], when: { field: 'op', in: ['send'] } }),
          str('sla', { pattern: '^[0-9]+[smhd]$', when: { field: 'op', in: ['send'] } }),
          str('format', { enum: ['text', 'card'], when: { field: 'op', in: ['send'] }, desc: '卡片格式才带可验证的回调身份；text 只发送正文' }),
          str('title', { when: { field: 'op', in: ['send'] }, desc: '决策块标题' }),
          str('card_title', { when: { field: 'op', in: ['send'] }, desc: '卡片 header 标题' }),
          obj('link', { when: { field: 'op', in: ['send'] }, desc: '可选链接按钮 {label,url,app_url}；只由调用方提供' }),
          str('id', { when: { field: 'op', in: ['send'] }, desc: '稳定请求 id；缺省由 operation_key 或输入派生' }),
          str('reply_to', { pattern: '^om_[A-Za-z0-9]+$', when: { field: 'op', in: ['send'] }, desc: '回复的原消息 id，必须属于配置群' }),
          str('event_id', { when: { field: 'op', in: ['send'] }, desc: '配合 transport=amg_send 回复具体入站事件 id' }),
          str('transport', { enum: ['amg_send', 'thread'], when: { field: 'op', in: ['send'] }, desc: '卡片投递方式：amg_send（Schema 2.0 卡片直发/回复并写入 card store）或 thread（默认线程 lane）' }),
        ],
        checks: [
          (input) =>
            input.approve_from !== undefined && input.on_timeout !== undefined && input.on_timeout !== 'escalate'
              ? '批准类 ask（带 approve_from）不得配自动默认动作，on_timeout 只能是 escalate'
              : null,
        ],
        examples: [
          'factory-cli channel ask --channel taco-room --task TACO-54 --question "M1 能否开工？" --option yes --option no --default yes --from owner --complete any --json',
          'factory-cli channel ask get ASK-1 --json',
          'factory-cli channel ask close ASK-1 --json',
        ],
      },
    ],
  },
  {
    object: 'repository',
    capability: 'repository',
    summary: '代码仓库与改动事实（GitHub 上是 PR）',
    verbs: [
      {
        verb: 'find',
        summary: '找出与某个 Task 相关的 PR，或列出外部 PR',
        readOnly: true,
        fields: [str('task', { desc: 'Task 键' }), bool('external', { desc: '只看外部贡献者的 PR' })],
        requireAnyOf: [['task', 'external']],
        examples: [
          'factory-cli repository find --task TACO-54 --json',
          'factory-cli repository find --external --json',
        ],
      },
      {
        verb: 'head',
        summary: '读 PR 当前 head SHA',
        readOnly: true,
        positional: POS_CHANGE,
        fields: [CHANGE_FACT],
        examples: ['factory-cli repository head owner/repo#12 --json'],
      },
      {
        verb: 'checks',
        summary: '读 PR 的检查结论（不把开放 PR 当已 merge）',
        readOnly: true,
        positional: POS_CHANGE,
        fields: [CHANGE_FACT],
        examples: ['factory-cli repository checks owner/repo#12 --json'],
      },
    ],
  },
  {
    object: 'compute',
    capability: 'compute',
    summary: 'VM / 工作树 / 快照资源（一般由 Runtime adapter 内部调用）',
    verbs: [
      {
        verb: 'list',
        summary: '列出可用资源',
        readOnly: true,
        examples: ['factory-cli compute list --json'],
      },
      {
        verb: 'acquire',
        summary: '获取一份资源',
        fields: [str('target'), field('slots', 'number')],
        examples: ['factory-cli compute acquire --target dev1 --json'],
      },
      {
        verb: 'release',
        summary: '释放一份资源',
        positional: [{ field: 'id', label: 'ID' }],
        fields: [str('id', { required: true })],
        examples: ['factory-cli compute release vm-1 --json'],
      },
    ],
  },
  {
    object: 'workflow',
    capability: undefined,   // core-handled: native Markdown, never adapter-bound
    summary: '原生方法：内置 / 全局 / 项目三层按 id 合并，项目覆盖全局、全局覆盖内置',
    verbs: [
      {
        verb: 'list',
        summary: '列出合并后的全部 workflow，含来源层、来源 hash 与被覆盖来源',
        readOnly: true,
        fields: [
          strs('runtime_capabilities', { desc: '实际 worker 能力（subagents / role_models / ui_control）；给出时报告 supported 与缺失能力' }),
        ],
        notes: [
          '不需要 .factory 配置：内置层永远存在，全局层（$FACTORY_HOME/.factory/workflows，默认 ~/.factory/workflows）与项目层（<repo>/.factory/workflows）缺失即空集。',
          '点文件与非 .md 文件（例如维护用的 SOURCES-*.md 之外的资料请自行放点目录）不会成为 workflow。',
        ],
        examples: ['factory-cli workflow list --json', 'factory-cli workflow list --runtime-capabilities subagents --json'],
      },
      {
        verb: 'resolve',
        summary: '解析一个裸 id 的完整定义：正文、body/来源 hash、依赖根、requires/forbids 并集',
        readOnly: true,
        fields: [str('id', { required: true, desc: '裸 workflow id，如 feature；不接受 <provider>/<id>' })],
        positional: [{ field: 'id', label: 'ID' }],
        notes: [
          '只有显式 base 才继承：body 追加带 `<!-- base: <id> -->` 分隔的 base 正文，requires/forbids/files/tools 取并集；覆盖只能加限制，不能放宽 base。',
          'dependencies.roots 是 files 真正用到的安装根（factory / global / project），与流程根分离；files 的裸路径相对 Factory skill 根。',
        ],
        examples: ['factory-cli workflow resolve --input \'{"id":"feature"}\' --json'],
      },
      {
        verb: 'import',
        summary: '一次性把已适配的原生 workflow 导入项目层或全局层（默认 dry-run，绝不软链）',
        fields: [
          str('from', { required: true, desc: '来源目录或单个 .md 文件（相对 --project 或绝对路径）' }),
          field('layer', 'enum', { enum: ['project', 'global'], default: 'project', desc: 'project → <repo>/.factory/workflows；global → $FACTORY_HOME/.factory/workflows' }),
          strs('ids', { desc: '只导入这些 id（逗号分隔或重复）' }),
          str('id', { desc: '单文件导入时重命名；其他情形拒绝' }),
          str('note', { desc: '适配说明，记录进 .imports.json 的 adaptation' }),
          bool('apply', { desc: '真正写入；省略即 dry-run' }),
        ],
        notes: [
          '导入只接受原生文件：frontmatter 合同完整、正文自足、无 provider/loop/上游 skills 路径；未适配的原文逐条列出原因并拒绝，不冒充迁移成功。',
          '三方比较：上次导入记录的 hash / 本地当前内容 / 新来源。本地改过的文件永不被覆盖，列为 conflict。',
          '运行时不读来源：写入后目标文件就是全部事实，来源 hash、版本与 commit 只记录在 .imports.json。',
        ],
        examples: [
          'factory-cli workflow import --from ~/playbooks --ids feature,bug-fix --json',
          'factory-cli workflow import --from ~/playbooks --layer global --note "由 Pstack 0.15.36 适配" --apply --json',
        ],
      },
    ],
  },
  {
    object: 'onboarding',
    capability: undefined,   // core-handled: discovery runs before any binding exists
    summary: '首次接入与会话上岗：只读发现项目与候选集成，核对已确认的配置是否真的可用，记录 enrollment（唯一的写入动词），或由 bootstrap 一次读出启动事实',
    verbs: [
      {
        verb: 'bootstrap',
        summary: '会话上岗：一次只读产出 project / execution / bot / onboarding / identity / runs / next_actions 的启动事实包',
        readOnly: true,
        fields: [
          str('identity', { desc: '要上岗的身份 id；省略时取 FACTORY_IDENTITY，再省略用 luna' }),
          str('asset', { desc: '该身份的章程路径；给出时比较 asset_changed（只读比较，不改写状态）' }),
        ],
        notes: [
          '只读：一个 packet，零写入；不 enroll、不绑定、不起 run、不写 .factory-state',
          'configured / ready / persistent_ready 为 false 时仍以 exit 0 返回事实；只有项目或配置完全读不出来才非零退出',
          'Luna 根据配置与宿主选择回复入口，默认使用当前会话；其他持久角色的 bot.mode 为 internal，进入项目群',
          '新会话的第一步就跑它：next_actions 是唯一待办来源；persistent_ready=false 只限制能做什么，不改变角色',
        ],
        examples: [
          'factory-cli onboarding bootstrap --identity luna --asset assets/agents/persistent/luna.md --json',
        ],
      },
      {
        verb: 'inspect',
        summary: '只读发现项目流程来源、当前 repo、默认值和候选集成（不需要已有配置，零写入）',
        readOnly: true,
        fields: [],
        notes: [
          '不调用 provider、不启动会话、不写 .factory/；config.exists=false 是正常结果，不是错误',
          '每行给 detected / supported / selected / recommended / missing，未支持的检测工具标 supported=false',
          'project_process 列出项目指令、流程文档和技能入口，供接入会话核对冲突',
        ],
        examples: ['factory-cli onboarding inspect --json'],
      },
      {
        verb: 'select-target',
        summary: '在准备工作树前为新开发任务选择一个健康且有空位的 Tern / tmux 目标',
        readOnly: true,
        fields: [],
        examples: ['factory-cli onboarding select-target --json'],
      },
      {
        verb: 'verify',
        summary: '核对已确认配置的绑定是否真的可用，分开报告 configured / ready 与唯一下一步',
        readOnly: true,
        fields: [str('identity', { desc: '身份 id；省略时取 FACTORY_IDENTITY，再省略用 luna' })],
        notes: [
          '对当前角色使用的绑定跑只读 check；其他持久角色跳过 Luna 的 AMG 私聊适配器，不创建 service、不启动宿主',
          '未绑定的能力不算阻塞：只绑定 workflow 的手动项目可以是 configured=true 且 ready=true',
        ],
        examples: ['factory-cli onboarding verify --json'],
      },
      {
        verb: 'host-declare',
        summary: '从指名集成的真实 manifest 产生当前宿主的自我声明（FACTORY_HOST_INTEGRATION）',
        readOnly: true,
        fields: [
          str('integration', { desc: '当前对话宿主的集成名；省略表示这条路径没有宿主声明（等价普通终端）' }),
          bool('export', { desc: '输出可直接 eval 的 shell export，而不是说明文本' }),
        ],
        notes: [
          '原生宿主的启动路径应运行本命令并导出其 env，而不是手写 FACTORY_HOST_INTEGRATION/FACTORY_HOST_CAPABILITIES',
          '只看该集成 manifest 的 capabilities.host；不写文件、不绑定、不安装、不发消息',
        ],
        examples: ['factory-cli onboarding host-declare --integration native-chat-host --export'],
      },
      {
        verb: 'enroll',
        summary: '记录 enrollment：把核实过的 AMG owner 与所选通道资源写进身份状态的 session 块（onboarding 唯一的写入口）',
        fields: [
          str('identity', { desc: '身份 id；省略时取 FACTORY_IDENTITY，再省略用 luna' }),
          str('channel_provider', { desc: '所选通道 provider（amg_channels 报出的 app_id）；与 resource 一起构成 session.channel，只给一半就只记一半' }),
          str('channel_resource', { desc: '该 provider 下的具体通道资源 id；已在状态里的旧值不会被省略的 flag 覆盖' }),
        ],
        notes: [
          'session 块保存稳定 owner 与 Luna 的通道资源，清除旧 session_id；cursor、payload、asset 原样保留',
          '从当前 AMG 会话读取稳定 owner；仅 Luna 可登记人机通道资源',
          '写回后返回 state_path 与 readEnrollment 事实，供 verify 的 persistent 段沿用；没有这份记录时 persistent_ready 恒为 false',
        ],
        examples: [
          'factory-cli onboarding enroll --identity hornet --json',
          'factory-cli onboarding enroll --identity luna --channel-provider lark --channel-resource lark-main --json',
        ],
      },
      {
        verb: 'reconcile',
        summary: '按 .factory/factory.yaml 外置声明对账当前会话的 AMG 具名 Inbox、订阅与定时任务（默认 dry-run；--apply 幂等恢复）',
        fields: [
          str('identity', { desc: '身份 id；省略时取 FACTORY_IDENTITY，再省略用 luna' }),
          bool('apply', { desc: '对 AMG 执行幂等对账；省略时仅只读报告漂移（dry-run）' }),
        ],
        notes: [
          '读取 .factory/factory.yaml 中 persist.agents.<role>.subscriptions、owner==<role> 的 persist.inboxes 与 persist.schedules。',
          '默认 dry-run 零写入；--apply 幂等创建缺失 Inbox、补齐 in-session 订阅、按 data.schedule_key 同步与停用定时任务。',
          '旧版 AMG 网关缺少 amg_inbox_list 时自动回退到 GET /api/v1/apps；缺少 amg_timer_list 时明确报告 timer_list_unsupported，绝不盲目重复建定时器。',
        ],
        examples: [
          'factory-cli onboarding reconcile --identity luna --json',
          'factory-cli onboarding reconcile --identity luna --apply --json',
        ],
      },
      {
        verb: 'bundle',
        summary: '预览、校验或生成 .factory/server/* 服务端部署资源包（skills-manifest / amg-client / envctl / bootstrap.sh）',
        fields: [
          bool('write', { desc: '将服务端资源包写入 .factory/server/*，并确保 /.factory/local.yaml 在 .gitignore 中' }),
          bool('check', { desc: '检查 .factory/server/* 是否缺失或存在漂移（有漂移返回 exit 1）' }),
        ],
        checks: [
          (input) => (input.write === true && input.check === true ? '--write 与 --check 不能同时使用' : null),
        ],
        notes: [
          '默认预览（或 --check 只读校验）；--write 写入 .factory/server/*（bootstrap.sh 自动设 0755）并幂等把 /.factory/local.yaml 加入 .gitignore。',
          '输出不含密钥、token 或本机绝对路径，可安全纳入版本管理。',
        ],
        examples: [
          'factory-cli onboarding bundle --json',
          'factory-cli onboarding bundle --check --json',
          'factory-cli onboarding bundle --write --json',
        ],
      },
      {
        verb: 'subagents',
        summary: '预览、检查或同步 Tier-3 子代理适配文件到 .agents/agents/（agy）、.omp/agents/（omp）与可选 .claude/agents/（claude-code）',
        fields: [
          bool('write', { desc: '将子代理定义同步写入目标目录，并清理已废弃的托管文件（不触碰无托管标记的自定义文件）' }),
          bool('check', { desc: '检查子代理适配文件是否缺失、变更或存在已废弃托管残留（有漂移返回 exit 1）' }),
          str('targets', { desc: '逗号分隔的目标 harness（默认 agy,omp；可选含 claude-code）' }),
        ],
        checks: [
          (input) => (input.write === true && input.check === true ? '--write 与 --check 不能同时使用' : null),
        ],
        notes: [
          '默认只读预览（或 --check 只读校验，漂移 exit 1）；--write 写入目标文件，且只清理含 <!-- factory-managed: subagent-sync --> 标记的废弃文件，绝不删除用户手写自定义子代理。',
          '来源为内置 skills/factory/assets/agents/subagents/*.md 合并项目覆盖 .factory/agents/subagents/*.md。',
        ],
        examples: [
          'factory-cli onboarding subagents --check --json',
          'factory-cli onboarding subagents --write --json',
          'factory-cli onboarding subagents --write --targets claude-code,omp --json',
        ],
      },
    ],
  },
  {
    object: 'orders',
    capability: undefined,   // core-handled object; manages .factory-state/local-orders.md overlay
    summary: '运行时本地规则覆盖层（.factory-state/local-orders.md）与只读基线（.factory/standing-orders.md）',
    verbs: [
      { verb: 'list', summary: '列出基线 standing-orders 与本地覆盖层（含冲突检测）', readOnly: true, fields: [], examples: ['factory-cli orders list --repo . --json'] },
      { verb: 'add', summary: '新增或更新一条运行时本地规则覆盖（不修改 .factory/standing-orders.md）', fields: [], examples: ['factory-cli orders add --repo . --key hornet-swarm --text "Hornet runs in-swarm" --json'] },
      { verb: 'remove', summary: '按 key 删除一条本地规则覆盖', fields: [], examples: ['factory-cli orders remove --repo . --key hornet-swarm --json'] },
      { verb: 'clear', summary: '清空所有本地规则覆盖（保留基线 standing-orders.md）', fields: [], examples: ['factory-cli orders clear --repo . --json'] },
    ],
  },
];

export function getObjectSpec(object: string): ObjectSpec | undefined {
  return OBJECTS.find((spec) => spec.object === object);
}

export function getVerbSpec(object: string, verb: string): VerbSpec | undefined {
  return getObjectSpec(object)?.verbs.find((spec) => spec.verb === verb);
}

export function getCommandSpec(command: string): CommandSpec | undefined {
  return TOP_COMMANDS.find((spec) => spec.command === command);
}

const REPO_CLI = 'bun skills/factory/scripts/factory-cli.ts --project .';

/**
 * Registry examples are written as `factory-cli <argv>` (the name the playbooks
 * use). Renderers turn them into one concrete, pasteable command so every
 * `--help` shows a line that actually runs.
 */
function exampleLine(example: string): string {
  return example.startsWith('factory-cli ') ? `${REPO_CLI} ${example.slice('factory-cli '.length)}` : example;
}

export function renderTopHelp(): string {
  const lines: string[] = [];
  lines.push('Factory IO CLI —— 一次性机械调用。不调度、不等待、不保留本地状态。');
  lines.push('');
  lines.push('用法:');
  lines.push(`  bun <factory>/scripts/factory-cli.ts [--project <repo>] <对象> <动词> --input '<JSON>' --json [--dry-run]`);
  lines.push('  bun <factory>/scripts/factory-cli.ts <顶层命令> [--json]');
  lines.push('');
  lines.push('顶层命令:');
  for (const spec of TOP_COMMANDS) {
    lines.push(`  ${spec.command.padEnd(8)} ${spec.summary}`);
  }
  lines.push('');
  lines.push('对象（每层都有 --help）:');
  for (const spec of OBJECTS) {
    lines.push(`  ${spec.object.padEnd(10)} ${spec.verbs.map((v) => v.verb).join(', ')}`);
    lines.push(`  ${' '.repeat(10)} ${spec.summary}`);
  }
  lines.push('');
  lines.push('Examples:');
  for (const spec of TOP_COMMANDS.slice(0, 2)) {
    for (const example of spec.examples) lines.push(`  ${example}`);
  }
  lines.push(`  ${exampleLine(OBJECTS[0]!.verbs[1]!.examples![0]!)}`);
  return lines.join('\n');
}

export function renderObjectHelp(spec: ObjectSpec): string {
  const lines: string[] = [];
  lines.push(`${spec.object} — ${spec.summary}`);
  lines.push(`绑定能力: ${spec.capability ? CAPABILITY_LABEL[spec.capability] ?? spec.capability : '核心（不经 adapter）'}`);
  lines.push('');
  lines.push('动词:');
  for (const verb of spec.verbs) {
    lines.push(`  ${verb.verb.padEnd(14)} ${verb.summary}`);
  }
  lines.push('');
  lines.push(`用法: bun <factory>/scripts/factory-cli.ts ${spec.object} <动词> [参数] [--input '<JSON>'] --json`);
  lines.push('');
  lines.push('Examples:');
  for (const verb of spec.verbs) {
    for (const example of verb.examples ?? []) lines.push(`  ${exampleLine(example)}`);
  }
  return lines.join('\n');
}

export function renderVerbHelp(spec: ObjectSpec, verb: VerbSpec): string {
  const lines: string[] = [];
  lines.push(`${spec.object} ${verb.verb} — ${verb.summary}`);
  lines.push(`绑定能力: ${spec.capability ? CAPABILITY_LABEL[spec.capability] ?? spec.capability : '核心'}${verb.core ? '（核心纯渲染）' : ''}`);
  const positionals = verb.positional ?? [];
  const usageParts = [`bun <factory>/scripts/factory-cli.ts`, '--project <repo>', spec.object, verb.verb];
  for (const positional of positionals) usageParts.push(positional.optional ? `[<${positional.label}>]` : `<${positional.label}>`);
  lines.push(`用法: ${usageParts.join(' ')} [--input '<JSON>'] [--json] [--dry-run]`);
  if ((verb.fields ?? []).length > 0 || positionals.length > 0) {
    lines.push('');
    lines.push('输入:');
    for (const positional of positionals) {
      const field = (verb.fields ?? []).find((candidate) => candidate.name === positional.field);
      const alternative = field ? `（与 --${(field.flag ?? field.name).replaceAll('_', '-')} 等价，二选一即可）` : '';
      lines.push(`  <${positional.label}>${positional.enum ? ` (${positional.enum.join('|')})` : ''} → input.${positional.field}${alternative}`);
    }
    for (const specField of verb.fields ?? []) {
      const required = specField.required ? (specField.when ? `必需（当 ${specField.when.field} ∈ ${JSON.stringify(specField.when.in)}）` : '必需') : '可选';
      const extra = [
        specField.enum ? `取值: ${specField.enum.join('|')}` : null,
        specField.pattern ? `匹配: ${specField.pattern}` : null,
        specField.desc ?? null,
      ]
        .filter((item): item is string => item !== null)
        .join('；');
      lines.push(`  --${(specField.flag ?? specField.name).replaceAll('_', '-')} <${specField.type}> ${required}${extra ? `；${extra}` : ''}`);
    }
  }
  if (verb.requireAnyOf) {
    lines.push('');
    lines.push(`至少给出其中一项: ${verb.requireAnyOf.map((group) => group.join(' | ')).join('，')}`);
  }
  if ((verb.notes ?? []).length > 0) {
    lines.push('');
    lines.push('说明:');
    for (const note of verb.notes ?? []) lines.push(`  - ${note}`);
  }
  lines.push('');
  lines.push('Examples:');
  for (const example of verb.examples ?? []) lines.push(`  ${exampleLine(example)}`);
  return lines.join('\n');
}
