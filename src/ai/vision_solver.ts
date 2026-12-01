import type { AiConfig, PresentationSlide, ProblemData } from '../types.js';

export interface AiVisionTestResult {
  success: boolean;
  message: string;
  elapsedMs: number;
}

export interface AiSolveResult {
  options: string[];
  textAnswer: string;
  requiresHandwritingOrPhoto: boolean;
  confidence: string;
  reason: string;
  modelName: string;
  elapsedMs: number;
  usedImage: boolean;
}

const TINY_TEST_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const PHOTO_REQUIREMENT_KEYWORDS = [
  '拍照上传',
  '拍照提交',
  '手写拍照',
  '在纸上',
  '纸上作答',
  '纸上写出',
  '纸上完成',
  '上传图片',
  '上传照片',
  '拍图上传',
  '手写并拍照',
  '手写上传',
  '画图上传',
];

export function hasAiCredentials(config?: AiConfig | null): config is AiConfig {
  return Boolean(
    config &&
      config.baseUrl.trim() &&
      config.apiKey.trim() &&
      config.model.trim()
  );
}

export function isAiReady(config?: AiConfig | null): config is AiConfig {
  return Boolean(config?.enabled && hasAiCredentials(config));
}

export function buildChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/chat/completions')) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

export function containsPhotoKeyword(text: string): boolean {
  if (!text) return false;
  return PHOTO_REQUIREMENT_KEYWORDS.some((kw) => text.includes(kw));
}

function problemTypeLabel(type: number): string {
  switch (type) {
    case 1:
      return '单选题';
    case 2:
      return '多选题';
    case 3:
      return '投票题';
    case 4:
      return '填空题';
    case 5:
      return '主观题';
    case 6:
      return '判断题';
    default:
      return '未知题型';
  }
}

async function downloadImageAsDataUri(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    if (!resp.ok) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length === 0) return null;
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    let mime = 'image/jpeg';
    if (ct.includes('png') || url.toLowerCase().includes('.png')) {
      mime = 'image/png';
    } else if (ct.includes('webp') || url.toLowerCase().includes('.webp')) {
      mime = 'image/webp';
    }
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function extractMessageText(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const choices = (data as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0] as Record<string, unknown> | undefined;
  const message = first?.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && 'text' in part
          ? String((part as Record<string, unknown>).text ?? '')
          : ''
      )
      .join('')
      .trim();
  }
  return '';
}

function extractErrorMessage(data: unknown, statusCode: number): string {
  let detail = '';
  if (data && typeof data === 'object') {
    const map = data as Record<string, unknown>;
    const err = map.error as Record<string, unknown> | undefined;
    if (err && typeof err === 'object' && err.message) {
      detail = String(err.message);
    } else if (map.message) {
      detail = String(map.message);
    }
  } else if (typeof data === 'string' && data.trim()) {
    detail = data.trim();
  }
  if (detail.length > 160) {
    detail = `${detail.slice(0, 160)}...`;
  }
  if (statusCode === 401) {
    return `鉴权失败 (401)：API Key 无效或已过期${detail ? `（${detail}）` : ''}`;
  }
  if (statusCode === 404) {
    return `接口或模型不存在 (404)：请检查 Base URL 与模型名称${detail ? `（${detail}）` : ''}`;
  }
  if (statusCode === 400 && detail.toLowerCase().includes('image')) {
    return `该模型不支持看图输入 (400)：请切换视觉多模态模型（${detail}）`;
  }
  return `请求异常 (HTTP ${statusCode})${detail ? `：${detail}` : ''}`;
}

const LATEX_ESCAPE_PREFIX_RE =
  /^(?:nabla|natural|neg|neq|ne(?![A-Za-z])|ni(?![A-Za-z])|nless|notin|not(?![A-Za-z])|nu(?![A-Za-z])|tan|tau|text|textbf|textit|textrm|therefore|theta|tilde|times|to(?![A-Za-z])|top(?![A-Za-z])|triangle|rangle|rceil|rfloor|rho|right|rightarrow|Rightarrow)/;

function stripThinkingAndFences(raw: string): string {
  let text = raw.trim();
  // 剥离推理模型的 <think>...</think> 思考块
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const closingThinkIdx = text.toLowerCase().lastIndexOf('</think>');
  if (closingThinkIdx !== -1) {
    text = text.slice(closingThinkIdx + '</think>'.length).trim();
  }
  if (text.includes('```')) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
    if (fenced && fenced[1]?.trim()) {
      text = fenced[1].trim();
    } else if (text.startsWith('```')) {
      const firstNl = text.indexOf('\n');
      if (firstNl !== -1) text = text.slice(firstNl + 1);
      const lastFence = text.lastIndexOf('```');
      if (lastFence !== -1) text = text.slice(0, lastFence);
      text = text.trim();
    }
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start !== -1) {
    text = end > start ? text.slice(start, end + 1) : text.slice(start);
  }
  return text.trim();
}

function sanitizeParsedControlChars(value: unknown): unknown {
  if (typeof value === 'string') {
    // 真实课堂答案不含退格(0x08)/换页(0x0c)控制符，还原被单反斜杠误吞的 \beta / \frac 等 LaTeX 前缀
    return value.replace(/\x08/g, '\\b').replace(/\x0c/g, '\\f');
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeParsedControlChars(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeParsedControlChars(v);
    }
    return out;
  }
  return value;
}

/**
 * 词法状态机 JSON 自愈修复器：
 * 1. 修复字符串内所有非法转义（如 \sigma、\alpha、\leq、\underline 等）
 * 2. 保护常见 LaTeX 宏命令（如 \neq、\theta、\frac、\beta、\right）免被误吞为控制字符
 * 3. 转义字符串内裸换行/回车/制表符，去除尾随逗号，自动闭合截断的引号与括号
 */
export function repairMalformedJson(input: string): string {
  const out: string[] = [];
  const stack: string[] = [];
  let inString = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (!inString) {
      if (ch === '"') {
        inString = true;
        out.push(ch);
      } else if (ch === '{' || ch === '[') {
        stack.push(ch);
        out.push(ch);
      } else if (ch === '}' || ch === ']') {
        if (
          stack.length > 0 &&
          ((ch === '}' && stack[stack.length - 1] === '{') ||
            (ch === ']' && stack[stack.length - 1] === '['))
        ) {
          stack.pop();
        }
        out.push(ch);
      } else {
        out.push(ch);
      }
      i++;
      continue;
    }

    // inString === true
    if (ch === '\\') {
      if (i + 1 >= input.length) {
        out.push('\\\\');
        i++;
        continue;
      }
      const next = input[i + 1];
      if (next === '\\' || next === '"' || next === '/') {
        out.push('\\', next);
        i += 2;
        continue;
      }
      if (next === 'u') {
        const hex = input.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out.push('\\u', hex);
          i += 6;
        } else {
          // 例如 \underline / \upsilon
          out.push('\\\\u');
          i += 2;
        }
        continue;
      }
      if (next === 'b' || next === 'f') {
        // 答案与解析中不会故意写入退格或换页符，一律视为 \beta / \frac 等 LaTeX 命令保护
        out.push('\\\\', next);
        i += 2;
        continue;
      }
      if (next === 'n' || next === 't' || next === 'r') {
        const tail = input.slice(i + 1, i + 16);
        if (LATEX_ESCAPE_PREFIX_RE.test(tail)) {
          out.push('\\\\', next);
        } else {
          out.push('\\', next);
        }
        i += 2;
        continue;
      }
      // 其余所有非法转义（如 \sigma、\alpha、\cdot、\leq、\{、\}）补为双反斜杠
      out.push('\\\\', next);
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = false;
      out.push(ch);
      i++;
      continue;
    }

    const code = ch.charCodeAt(0);
    if (ch === '\n') {
      out.push('\\n');
    } else if (ch === '\r') {
      out.push('\\r');
    } else if (ch === '\t') {
      out.push('\\t');
    } else if (code < 0x20) {
      out.push(' ');
    } else {
      out.push(ch);
    }
    i++;
  }

  if (inString) {
    out.push('"');
  }

  let repaired = out.join('');
  // 去掉结构末尾非法尾随逗号（仅处理逗号后直接跟空白及闭合括号的场景）
  repaired = repaired.replace(/,\s*([}\]])/g, '$1');
  repaired = repaired.replace(/,\s*$/, '');

  // 自动闭合截断的数组与对象
  while (stack.length > 0) {
    const open = stack.pop();
    repaired += open === '{' ? '}' : ']';
  }
  return repaired;
}

function extractArrayItemsFromBody(body: string): string[] {
  const items: string[] = [];
  const quotedRe = /"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g;
  let m: RegExpExecArray | null;
  while ((m = quotedRe.exec(body)) !== null) {
    const rawVal = (m[1] ?? m[2] ?? '').trim();
    if (!rawVal) continue;
    items.push(
      rawVal
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
        .trim()
    );
  }
  if (items.length > 0) return items;
  return body
    .split(/[,，\s]+/)
    .map((s) => s.replace(/^["']|["']$/g, '').trim())
    .filter(Boolean);
}

/**
 * 正则字段级强行打捞：
 * 即使 reason 内存在未转义双引号或尾部截断导致完整 JSON 仍无法解析，
 * 只要核心答案字段（options / blanks / textAnswer）完好，照常提取交卷。
 */
export function salvageAiFieldsByRegex(
  text: string
): Record<string, unknown> | null {
  const result: Record<string, unknown> = {};

  const optArrMatch = /"options"\s*:\s*\[([^\]]*)\]/i.exec(text);
  if (optArrMatch) {
    result.options = extractArrayItemsFromBody(optArrMatch[1]);
  } else {
    const optStrMatch = /"options"\s*:\s*"([^"]+)"/i.exec(text);
    if (optStrMatch?.[1]?.trim()) {
      result.options = [optStrMatch[1].trim()];
    }
  }

  const blanksArrMatch = /"blanks"\s*:\s*\[([^\]]*)\]/i.exec(text);
  if (blanksArrMatch) {
    result.blanks = extractArrayItemsFromBody(blanksArrMatch[1]);
  }

  const textAnsMatch =
    /"textAnswer"\s*:\s*"((?:\\.|[^"\\])*)"/i.exec(text) ??
    /"textAnswer"\s*:\s*"([\s\S]{1,800})$/i.exec(text);
  if (textAnsMatch?.[1]?.trim()) {
    result.textAnswer = textAnsMatch[1]
      .replace(/\\n/g, '\n')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\')
      .trim();
  }

  const photoMatch = /"requiresHandwritingOrPhoto"\s*:\s*(true|false)/i.exec(text);
  result.requiresHandwritingOrPhoto = photoMatch
    ? photoMatch[1].toLowerCase() === 'true'
    : false;

  const confMatch = /"confidence"\s*:\s*"(high|medium|low)"/i.exec(text);
  result.confidence = confMatch ? confMatch[1].toLowerCase() : 'medium';

  const reasonMatch = /"reason"\s*:\s*"((?:\\.|[^"\\]){1,180})/i.exec(text);
  result.reason = reasonMatch?.[1]?.trim() || 'AI 已完成审题（解析文本已自动精简）';

  const hasOptions = Array.isArray(result.options) && result.options.length > 0;
  const hasBlanks = Array.isArray(result.blanks) && result.blanks.length > 0;
  const hasText =
    typeof result.textAnswer === 'string' && result.textAnswer.trim().length > 0;

  if (!hasOptions && !hasBlanks && !hasText) {
    return null;
  }
  return result;
}

export function parseAiJsonObject(raw: string): Record<string, unknown> {
  const text = stripThinkingAndFences(raw);
  if (!text) {
    throw new Error('AI 返回内容为空');
  }

  // 第 1 层：标准 JSON 解析
  try {
    const decoded = JSON.parse(text);
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      return sanitizeParsedControlChars(decoded) as Record<string, unknown>;
    }
  } catch {
    // 进入第 2 层自愈修复
  }

  // 第 2 层：词法状态机自愈修复（兼容 LaTeX 反斜杠、裸换行、尾随逗号、尾部截断）
  let repairErr: unknown = null;
  try {
    const repaired = repairMalformedJson(text);
    const decoded = JSON.parse(repaired);
    if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
      return sanitizeParsedControlChars(decoded) as Record<string, unknown>;
    }
  } catch (err) {
    repairErr = err;
  }

  // 第 3 层：正则字段级打捞（无视 reason 损坏，抢救已算出的核心答案）
  const salvaged = salvageAiFieldsByRegex(text);
  if (salvaged) {
    return salvaged;
  }

  throw new Error(
    `AI 返回 JSON 解析失败：${String(repairErr ?? '格式不合法').slice(0, 140)}`
  );
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((e) => (e === null || e === undefined ? '' : String(e).trim()))
      .filter(Boolean);
  }
  if (typeof value === 'string' && value.trim()) {
    return [value.trim()];
  }
  return [];
}

function normalizeForValueCompare(s: string): string {
  return s.replace(/[\s$（）()【】\[\]、，。.,:：'"`]/g, '').toLowerCase();
}

function mapSingleOption(
  candidate: string,
  validKeys: string[],
  optionValues?: Array<{ key: string; value: string }>
): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  if (validKeys.length === 0) return trimmed.toUpperCase();

  for (const key of validKeys) {
    if (key.toLowerCase() === trimmed.toLowerCase()) return key;
  }

  // 兼容 "B. sin(2x)"、"选项B"、"(B)" 等格式
  const leading = /^(?:选项\s*|[(（])?([A-Ha-h])(?:[)）]|[\.\s、:：]|$)/.exec(trimmed);
  if (leading) {
    const letter = leading[1].toLowerCase();
    for (const key of validKeys) {
      if (key.toLowerCase() === letter) return key;
    }
  }

  // 兼容判断题常见别名（对/错、正确/错误、T/F、√/×）
  const lower = trimmed.toLowerCase();
  const trueAliases = new Set(['true', 't', '对', '正确', '√', '是', 'yes', '1']);
  const falseAliases = new Set(['false', 'f', '错', '错误', '×', '否', 'no', '0']);
  if (trueAliases.has(lower)) {
    for (const key of validKeys) {
      if (key.toLowerCase() === 'true' || key.toUpperCase() == 'A') return key;
    }
  }
  if (falseAliases.has(lower)) {
    for (const key of validKeys) {
      if (key.toLowerCase() === 'false' || key.toUpperCase() === 'B') return key;
    }
  }

  // 兜底反查选项内容：当 AI 误将选项文本而非选项键填入 options 时自动映射回 option.key
  if (optionValues && optionValues.length > 0) {
    const normCand = normalizeForValueCompare(trimmed);
    if (normCand.length >= 2) {
      for (const opt of optionValues) {
        const normVal = normalizeForValueCompare(opt.value);
        if (
          normVal.length >= 2 &&
          (normVal === normCand ||
            normVal.includes(normCand) ||
            normCand.includes(normVal))
        ) {
          return opt.key;
        }
      }
    }
  }

  return null;
}

export function validateChoiceOptions(params: {
  rawOptions: string[];
  validKeys: string[];
  problemType: number;
  pollingCount?: number;
  optionValues?: Array<{ key: string; value: string }>;
}): string[] {
  const { rawOptions, validKeys, problemType, pollingCount, optionValues } = params;
  if (rawOptions.length === 0) return [];

  const expanded: string[] = [];
  for (const raw of rawOptions) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    if (validKeys.some((k) => k.toLowerCase() === cleaned.toLowerCase())) {
      expanded.push(cleaned);
      continue;
    }
    if (
      cleaned.length > 1 &&
      /^[A-Za-z]+$/.test(cleaned) &&
      validKeys.every((k) => k.length === 1)
    ) {
      for (const ch of cleaned) expanded.push(ch);
      continue;
    }
    expanded.push(cleaned);
  }

  const matched: string[] = [];
  for (const cand of expanded) {
    const mapped = mapSingleOption(cand, validKeys, optionValues);
    if (mapped && !matched.includes(mapped)) {
      matched.push(mapped);
    }
  }
  if (matched.length === 0) return [];

  if (validKeys.length > 0) {
    matched.sort((a, b) => validKeys.indexOf(a) - validKeys.indexOf(b));
  }

  if (problemType === 1 || problemType === 6) {
    return [matched[0]];
  }
  if (problemType === 3) {
    const limit = pollingCount && pollingCount > 0 ? pollingCount : 1;
    return matched.slice(0, limit);
  }
  return matched;
}

export async function testVisionConnection(
  config: AiConfig
): Promise<AiVisionTestResult> {
  if (!hasAiCredentials(config)) {
    return {
      success: false,
      message: '请先填写完整的 Base URL、API Key 与视觉模型名称',
      elapsedMs: 0,
    };
  }

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(buildChatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.model.trim(),
        temperature: 0.0,
        max_tokens: 32,
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: '这是一个看图接口连通性测试，请仅回复 OK 两个字母。',
              },
              {
                type: 'image_url',
                image_url: {
                  url: `data:image/png;base64,${TINY_TEST_PNG_BASE64}`,
                },
              },
            ],
          },
        ],
      }),
      signal: controller.signal,
    });

    const elapsedMs = Date.now() - startedAt;
    const text = await resp.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // keep raw text
    }

    if (resp.ok) {
      const content = extractMessageText(parsed);
      if (content) {
        return {
          success: true,
          message: `视觉看图接口验证成功（延迟 ${elapsedMs}ms）`,
          elapsedMs,
        };
      }
      return {
        success: false,
        message: '接口返回成功但未包含有效回复内容，请检查模型名称',
        elapsedMs,
      };
    }

    return {
      success: false,
      message: extractErrorMessage(parsed, resp.status),
      elapsedMs,
    };
  } catch (err) {
    return {
      success: false,
      message: `请求失败：${String(err).slice(0, 140)}`,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function solveProblemWithVisionAi(params: {
  config: AiConfig;
  problem: ProblemData;
  slide?: PresentationSlide;
  courseTitle?: string;
  minimalMode?: boolean;
  correctionHint?: string;
  preferThumbnail?: boolean;
  skipImage?: boolean;
}): Promise<AiSolveResult> {
  const {
    config,
    problem,
    slide,
    courseTitle,
    minimalMode = false,
    correctionHint,
    preferThumbnail = false,
    skipImage = false,
  } = params;
  if (!hasAiCredentials(config)) {
    throw new Error('未配置完整的 AI 视觉模型参数');
  }

  const startedAt = Date.now();
  let imageDataUri: string | null = null;
  if (!skipImage && slide) {
    const orderedUrls = preferThumbnail
      ? [slide.thumbnail, slide.cover, slide.coverAlt]
      : [slide.coverAlt, slide.cover, slide.thumbnail];
    const candidateUrls: string[] = [];
    for (const u of orderedUrls) {
      const trimmed = (u ?? '').trim();
      if (trimmed && !candidateUrls.includes(trimmed)) {
        candidateUrls.push(trimmed);
      }
    }
    for (const url of candidateUrls) {
      imageDataUri = await downloadImageAsDataUri(url);
      if (imageDataUri) break;
    }
  }

  const shapeTexts = (slide?.shapes ?? [])
    .map((s) => (s.text ?? '').trim())
    .filter(Boolean);
  const pptShapeText = shapeTexts.join('\n');
  const localPhotoHint =
    containsPhotoKeyword(problem.body) || containsPhotoKeyword(pptShapeText);

  const typeLabel = problemTypeLabel(problem.problemType);
  const optionKeys = problem.options
    .map((o) => o.key.trim())
    .filter(Boolean);
  const optionValues = problem.options
    .map((o) => ({ key: o.key.trim(), value: o.value.trim() }))
    .filter((o) => o.key && o.value);
  const optionsDesc = problem.options
    .map((o) =>
      o.value.trim()
        ? `- 选项键 "${o.key}": ${o.value.trim()}`
        : `- 选项键 "${o.key}"（内容请看 PPT 图片）`
    )
    .join('\n');
  const blankCount = problem.blanks.length || 1;

  const lines: string[] = [
    '请结合提供的雨课堂 PPT 题目图片与下方元数据，严谨解答本题。',
    `课程名称：${courseTitle?.trim() || '未知课程'}`,
    `题型：${typeLabel} (problemType=${problem.problemType})`,
    problem.body.trim()
      ? `接口题干文本：${problem.body.trim()}`
      : '接口题干文本为空，请直接仔细阅读 PPT 图片中的题干、公式、图表与选项！',
  ];

  if (pptShapeText) {
    lines.push(`PPT 文本框提取内容：\n${pptShapeText}`);
  }

  if (
    problem.problemType === 1 ||
    problem.problemType === 2 ||
    problem.problemType === 3 ||
    problem.problemType === 6
  ) {
    lines.push(
      `可用选项键列表（必须严格从下列键中选择）：${optionKeys.join(', ')}`
    );
    lines.push(optionsDesc);
    if (problem.problemType === 1 || problem.problemType === 6) {
      lines.push(
        '约束：本题为单选/判断题，options 数组必须且只能包含 1 个最准确的选项键。'
      );
    } else if (problem.problemType === 2) {
      lines.push(
        '约束：本题为多选题，options 数组包含所有正确选项键（通常 2 个及以上）。'
      );
    } else {
      const maxPoll = problem.pollingCount ?? 1;
      lines.push(
        `约束：本题为投票题，请选出最合理或主流的选项键，options 数量为 1~${maxPoll} 项。`
      );
    }
  } else if (problem.problemType === 4) {
    lines.push(
      `约束：本题为填空题，共有 ${blankCount} 个空。请在 blanks 数组中严格按顺序给出 ${blankCount} 个简洁精准的填空字符串（不要带多余标点或序号）。`
    );
  } else if (problem.problemType === 5) {
    lines.push(
      '约束：本题为主观简答题。请在 textAnswer 中用简洁自然的大学生课堂作答口吻写出要点清晰的答案（不要说“作为AI”）。同时仔细检查图片或题干是否要求“手写拍照上传 / 在纸上写出过程拍照上传”，若要求请将 requiresHandwritingOrPhoto 设为 true。'
    );
  }

  if (correctionHint?.trim()) {
    lines.push(`【上次作答异常纠错要求】${correctionHint.trim()}`);
  }

  if (minimalMode) {
    lines.push(`【极简保底模式】严禁输出任何公式、反斜杠或解释文字，将 reason 固定为空字符串 ""，仅输出严格合法的极简 JSON 对象：
{
  "options": ["仅单选/多选/投票/判断题填写选项键，否则 []"],
  "blanks": ["仅填空题填写，否则 []"],
  "textAnswer": "仅主观题填写，否则留空",
  "requiresHandwritingOrPhoto": false,
  "confidence": "high",
  "reason": ""
}`);
  } else {
    lines.push(`请**严格仅输出一个合法的 JSON 对象**（不要输出任何额外说明、思考过程或代码块以外的文字）。
JSON 格式硬性规范：
1. reason 限 40 字以内，数学符号一律使用纯中文或 Unicode（如 ≠、σ²、≤、α），**严禁在 JSON 字符串中写入未双转义的 LaTeX 反斜杠 \\**；
2. 字符串内禁止裸换行或未转义双引号，先输出答案字段再输出 reason：
{
  "options": ["选项键，仅单选/多选/投票/判断题填写，否则留空数组 []"],
  "blanks": ["填空答案，仅填空题填写，否则留空数组 []"],
  "textAnswer": "主观题答案，仅主观题填写，否则留空字符串",
  "requiresHandwritingOrPhoto": false,
  "confidence": "high",
  "reason": "一句简短中文依据（不含反斜杠）"
}`);
  }

  const userContent: Array<Record<string, unknown>> = [
    { type: 'text', text: lines.join('\n') },
  ];
  if (imageDataUri) {
    userContent.push({
      type: 'image_url',
      image_url: { url: imageDataUri },
    });
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  let resp: Response;
  let bodyText: string;
  try {
    resp = await fetch(buildChatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: config.model.trim(),
        temperature: minimalMode ? 0.05 : 0.1,
        max_tokens: minimalMode && problem.problemType !== 5 ? 256 : 1536,
        messages: [
          {
            role: 'system',
            content:
              '你是一位精通大学各学科（高数、线代、物理、计算机、思政、英语、经管等）的随堂解题专家。你必须仔细观察 PPT 图片中的每一个公式符号、下标与选项，只返回严格合法的 JSON 对象，严禁在 JSON 字符串中输出未转义的 LaTeX 单反斜杠。',
          },
          {
            role: 'user',
            content: userContent,
          },
        ],
      }),
      signal: controller.signal,
    });
    bodyText = await resp.text();
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Date.now() - startedAt;
  let respJson: unknown = bodyText;
  try {
    respJson = JSON.parse(bodyText);
  } catch {
    // keep raw
  }

  if (!resp.ok) {
    throw new Error(extractErrorMessage(respJson, resp.status));
  }

  const rawText = extractMessageText(respJson);
  if (!rawText) {
    throw new Error('AI 返回内容为空');
  }

  const parsed = parseAiJsonObject(rawText);
  const aiRequiresPhoto = parsed.requiresHandwritingOrPhoto === true;
  const confidence =
    typeof parsed.confidence === 'string' && parsed.confidence.trim()
      ? parsed.confidence.trim().toLowerCase()
      : 'medium';
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';

  if (problem.problemType === 5) {
    let textAns =
      typeof parsed.textAnswer === 'string' ? parsed.textAnswer.trim() : '';
    if (!textAns && reason) textAns = reason;
    if (!textAns) throw new Error('AI 未能生成有效的主观题草稿');
    return {
      options: [],
      textAnswer: textAns,
      requiresHandwritingOrPhoto: aiRequiresPhoto || localPhotoHint,
      confidence,
      reason,
      modelName: config.model.trim(),
      elapsedMs,
      usedImage: imageDataUri !== null,
    };
  }

  if (problem.problemType === 4) {
    const rawBlanks = readStringList(parsed.blanks);
    const fallbackOpts = readStringList(parsed.options);
    const rawList = rawBlanks.length ? rawBlanks : fallbackOpts;
    const normalized = rawList.length
      ? rawList
      : typeof parsed.textAnswer === 'string' && parsed.textAnswer.trim()
        ? [parsed.textAnswer.trim()]
        : [];
    if (normalized.length === 0) {
      throw new Error('AI 未能给出有效填空答案');
    }
    const finalBlanks: string[] = [];
    for (let i = 0; i < blankCount; i++) {
      finalBlanks.push(
        i < normalized.length ? normalized[i] : normalized[normalized.length - 1]
      );
    }
    return {
      options: finalBlanks,
      textAnswer: '',
      requiresHandwritingOrPhoto: false,
      confidence,
      reason,
      modelName: config.model.trim(),
      elapsedMs,
      usedImage: imageDataUri !== null,
    };
  }

  const rawOptions = readStringList(parsed.options);
  const validated = validateChoiceOptions({
    rawOptions,
    validKeys: optionKeys,
    problemType: problem.problemType,
    pollingCount: problem.pollingCount,
    optionValues,
  });
  if (validated.length === 0) {
    throw new Error(
      `AI 给出的选项 (${rawOptions.join(',')}) 与本题合法选项 (${optionKeys.join(',')}) 不匹配`
    );
  }

  return {
    options: validated,
    textAnswer: '',
    requiresHandwritingOrPhoto: false,
    confidence,
    reason,
    modelName: config.model.trim(),
    elapsedMs,
    usedImage: imageDataUri !== null,
  };
}

function isNonRetryableAiError(err: unknown): boolean {
  const msg = String(err);
  return msg.includes('(401)') || msg.includes('(404)') || msg.includes('未配置完整');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 三阶自适应容错审题：
 * 第 1 阶：标准高清图 + 完整提示词
 * 第 2 阶：携带纠错提示 + 图像异常时自动降级缩略图/纯文本
 * 第 3 阶：极简保底模式（关闭 reason，避免公式/长文本引发一切超时与格式异常）
 */
export async function solveProblemWithVisionAiWithRetry(params: {
  config: AiConfig;
  problem: ProblemData;
  slide?: PresentationSlide;
  courseTitle?: string;
  retryDelayMs?: [number, number];
}): Promise<AiSolveResult> {
  const [delay1, delay2] = params.retryDelayMs ?? [1200, 2000];
  let lastErr: unknown;

  // Attempt 1: 标准模式
  try {
    return await solveProblemWithVisionAi({
      config: params.config,
      problem: params.problem,
      slide: params.slide,
      courseTitle: params.courseTitle,
    });
  } catch (err) {
    lastErr = err;
    if (isNonRetryableAiError(err)) throw err;
  }

  const err1Msg = String(lastErr);
  const imageFailed =
    err1Msg.includes('(400)') ||
    err1Msg.toLowerCase().includes('image') ||
    err1Msg.toLowerCase().includes('payload');
  const hasTextContext =
    params.problem.body.trim().length > 0 ||
    (params.slide?.shapes ?? []).some((s) => (s.text ?? '').trim().length > 0);

  if (delay1 > 0) await sleepMs(delay1);

  // Attempt 2: 纠错重试 + 图片降级兜底
  try {
    return await solveProblemWithVisionAi({
      config: params.config,
      problem: params.problem,
      slide: params.slide,
      courseTitle: params.courseTitle,
      correctionHint: `上一次输出失败（${err1Msg.slice(0, 90)}）。请务必只输出严格合法 JSON，不要写任何 LaTeX 反斜杠，选项键必须严格从可用列表选取。`,
      preferThumbnail: !imageFailed,
      skipImage: imageFailed && hasTextContext,
    });
  } catch (err) {
    lastErr = err;
    if (isNonRetryableAiError(err)) throw err;
  }

  if (delay2 > 0) await sleepMs(delay2);

  // Attempt 3: 极简保底模式（零 reason，彻底杜绝格式与超长截断）
  return await solveProblemWithVisionAi({
    config: params.config,
    problem: params.problem,
    slide: params.slide,
    courseTitle: params.courseTitle,
    minimalMode: true,
    preferThumbnail: true,
    skipImage: imageFailed && hasTextContext,
  });
}
