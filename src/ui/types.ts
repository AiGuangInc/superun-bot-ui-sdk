import type { ReactNode } from 'react';
import type { Components } from 'react-markdown';
import type { CachedMediaPreview } from '../core/media-cache.js';
import type {
  BotAttachment, BotConnectorCard, BotConnectorCardAction, BotConnectorStatus, BotFileDownloadUrl, BotMessage, BotMessagePart,
  BotQuestionAnswerOptions, RequestOptions,
} from '../core/types.js';

interface GroupUILabels {
  reply: string;
  replyingTo: (message: string) => string;
  cancelReply: string;
  missingThreadRoot: string;
  recipient: string;
  groupLeader: string;
  sentToBot: string;
  receivedFromBot: string;
}

interface ConnectorUILabels {
  connectorDeviceHint: string;
  connectorManagedHint: string;
  connectorManagedCodeHint: string;
  connectorManualHint: string;
  connectorCopyCodeAndOpen: string;
  connectorOpenLogin: string;
  connectorReopenLogin: string;
  connectorConfirmDone: string;
  connectorChecking: string;
  connectorWaitingBrowser: string;
  connectorCodePlaceholder: string;
  connectorSubmitCode: string;
  connectorSubmitting: string;
  connectorSaveSecrets: string;
  connectorSaving: string;
  connectorSecretsRequired: (fields: string) => string;
  connectorCodeRequired: string;
  connectorCodeRejected: string;
  connectorStillWaiting: string;
  connectorVerifyFailed: string;
  connectorHelpLink: string;
}

interface AnchorUILabels {
  anchors: string;
  jumpToMessage: (preview: string) => string;
  newerHistory: string;
  closeAnchors: string;
}

export interface BotUILabels extends Partial<GroupUILabels>, Partial<AnchorUILabels>, Partial<ConnectorUILabels> {
  assistant: string;
  you: string;
  placeholder: string;
  send: string;
  sending?: string;
  stop: string;
  attach: string;
  dropFiles?: string;
  removeAttachment: (name: string) => string;
  uploading: string;
  uploadFailed: string;
  toolRunning: string;
  toolCompleted: string;
  toolFailed: string;
  toolInterrupted: string;
  toolInput: string;
  toolOutput: string;
  emptyTitle: string;
  emptyDescription: string;
  loading: string;
  thinking: string;
  subagentRunning?: string;
  subagentRunningCount?: (count: number) => string;
  subagentWorking?: string;
  subagentWorkingCount?: (count: number) => string;
  stopSubagents?: string;
  reconnecting: string;
  connectionFailed: string;
  requestFailed: string;
  requestUnknown: string;
  retry: string;
  latest: string;
  olderHistory: string;
  copy: string;
  copied: string;
  copyFailed: string;
  code: string;
  attachment: string;
  messages: string;
  composer: string;
  authorizeConnector: string;
  confirmConnector: string;
  cancelConnector: string;
  downloadFile: string;
  answerQuestion: string;
  questionAnswered: string;
  submitAnswers?: string;
  skipQuestion?: string;
  questionSkipped?: string;
  otherOption?: string;
  otherPlaceholder?: string;
  multiSelectHint?: string;
  questionRequired?: string;
  suggestions?: string;
  dismissSuggestions?: string;
  connectorStatus: (status: string) => string;
}

interface SubagentUILabels {
  subagentRunning: string;
  subagentRunningCount: (count: number) => string;
  subagentWorking: string;
  subagentWorkingCount: (count: number) => string;
  stopSubagents: string;
  dropFiles: string;
  suggestions: string;
  dismissSuggestions: string;
}

export const botUIEnglish: BotUILabels & GroupUILabels & AnchorUILabels & SubagentUILabels & ConnectorUILabels = {
  assistant: 'Assistant', you: 'You', placeholder: 'Ask anything…', send: 'Send message', sending: 'Sending…', stop: 'Stop response',
  attach: 'Add attachment', dropFiles: 'Drop files to attach', removeAttachment: name => `Remove ${name}`, uploading: 'Uploading', uploadFailed: 'Upload failed',
  toolRunning: 'Working', toolCompleted: 'Completed', toolFailed: 'Failed', toolInterrupted: 'Stopped',
  toolInput: 'Input', toolOutput: 'Result', emptyTitle: 'Where should we start?',
  emptyDescription: 'Ask a question, share a file, or explore an idea.', loading: 'Loading conversation…',
  thinking: 'Working on it',
  subagentRunning: 'Background task running · You can keep chatting',
  subagentRunningCount: count => count > 1
    ? `${count} background tasks running · You can keep chatting`
    : 'Background task running · You can keep chatting',
  subagentWorking: 'Background task running',
  subagentWorkingCount: count => count > 1 ? `${count} background tasks running` : 'Background task running',
  stopSubagents: 'Stop tasks',
  reconnecting: 'Reconnecting…', connectionFailed: 'Connection interrupted',
  requestFailed: 'Something went wrong. Please try again.',
  requestUnknown: 'The request result is unconfirmed. Check the conversation before deciding whether to send again.',
  retry: 'Reconnect', latest: 'Jump to latest', olderHistory: 'Load earlier messages',
  copy: 'Copy', copied: 'Copied', copyFailed: 'Could not copy', code: 'Code', attachment: 'Attachment',
  messages: 'Conversation messages', composer: 'Message',
  authorizeConnector: 'Authorize', confirmConnector: 'Check authorization', cancelConnector: 'Cancel',
  downloadFile: 'Download', answerQuestion: 'Send answer', questionAnswered: 'Answered',
  submitAnswers: 'Submit', skipQuestion: 'Skip', questionSkipped: 'Skipped',
  otherOption: 'Other', otherPlaceholder: 'Type your answer…', multiSelectHint: 'Multi-select',
  questionRequired: 'Please answer all questions before submitting.',
  suggestions: 'Suggested next steps', dismissSuggestions: 'Hide suggestions',
  reply: 'Reply', replyingTo: message => `Replying to ${message}`, cancelReply: 'Cancel reply',
  missingThreadRoot: 'Earlier thread message', recipient: 'Send to', groupLeader: 'Group leader',
  sentToBot: 'Sent message to', receivedFromBot: 'Message from',
  anchors: 'Message anchors', jumpToMessage: preview => `Jump to: ${preview}`,
  newerHistory: 'Load newer messages', closeAnchors: 'Close',
  connectorDeviceHint: 'Copy the one-time device code, then confirm it on the authorization page. The credential is saved automatically.',
  connectorManagedHint: 'Open the sign-in page and confirm in your browser. Completion is detected automatically.',
  connectorManagedCodeHint: 'Open the sign-in page, then paste the code it shows below.',
  connectorManualHint: 'Ask the assistant to finish the sign-in and save the credential, then check the status here.',
  connectorCopyCodeAndOpen: 'Copy code and open page', connectorOpenLogin: 'Open sign-in page', connectorReopenLogin: 'Reopen sign-in page',
  connectorConfirmDone: 'I have authorized', connectorChecking: 'Checking…', connectorWaitingBrowser: 'Waiting for browser confirmation…',
  connectorCodePlaceholder: 'Paste the code from the page…', connectorSubmitCode: 'Submit code', connectorSubmitting: 'Verifying…',
  connectorSaveSecrets: 'Save and verify', connectorSaving: 'Saving…',
  connectorSecretsRequired: fields => `Fill in the required fields: ${fields}`,
  connectorCodeRequired: 'Enter the code shown on the sign-in page first.',
  connectorCodeRejected: 'The code was rejected or has expired. Check it and try again.',
  connectorStillWaiting: 'Authorization is not complete yet. Finish it in the opened page, then try again.',
  connectorVerifyFailed: 'The credential could not be verified. Check it and try again.',
  connectorHelpLink: 'How to get it',
  connectorStatus: status => ({
    configured: 'Configuration saved', authorization_required: 'Authorization required',
    pending: 'Waiting for authorization', applying: 'Waiting for the current turn to finish',
    connected: 'Connected', verification_failed: 'Connection verification failed', failed: 'Authorization failed',
    expired: 'Authorization expired', cancelled: 'Cancelled', disconnected: 'Disconnected', superseded: 'Replaced',
  })[status] ?? status,
};

export const botUIChinese: BotUILabels & GroupUILabels & AnchorUILabels & SubagentUILabels & ConnectorUILabels = {
  assistant: '助手', you: '你', placeholder: '发送消息，或分享一个想法…', send: '发送消息', sending: '发送中…', stop: '停止回复',
  attach: '添加附件', dropFiles: '松开以上传附件', removeAttachment: name => `移除 ${name}`, uploading: '上传中', uploadFailed: '上传失败',
  toolRunning: '进行中', toolCompleted: '已完成', toolFailed: '失败', toolInterrupted: '已停止',
  toolInput: '输入', toolOutput: '结果', emptyTitle: '想从哪里开始？',
  emptyDescription: '问一个问题、分享一份文件，或一起探索新的想法。', loading: '正在加载对话…',
  thinking: '正在处理',
  subagentRunning: '后台任务进行中，可继续对话',
  subagentRunningCount: count => count > 1 ? `${count} 个后台任务进行中，可继续对话` : '后台任务进行中，可继续对话',
  subagentWorking: '后台任务进行中',
  subagentWorkingCount: count => count > 1 ? `${count} 个后台任务进行中` : '后台任务进行中',
  stopSubagents: '停止任务',
  reconnecting: '正在重新连接…', connectionFailed: '连接已中断',
  requestFailed: '操作失败，请稍后重试。', requestUnknown: '尚未确认操作结果，请先检查会话记录，再决定是否重发。',
  retry: '重新连接', latest: '回到最新消息', olderHistory: '加载更早消息',
  copy: '复制', copied: '已复制', copyFailed: '复制失败', code: '代码', attachment: '附件',
  messages: '对话消息', composer: '消息',
  authorizeConnector: '去授权', confirmConnector: '检查授权状态', cancelConnector: '取消',
  downloadFile: '下载', answerQuestion: '发送答案', questionAnswered: '已回答',
  submitAnswers: '提交', skipQuestion: '跳过', questionSkipped: '已跳过',
  otherOption: '其他', otherPlaceholder: '请输入其他内容…', multiSelectHint: '可多选',
  questionRequired: '请先完成所有问题再提交。',
  suggestions: '推荐下一步', dismissSuggestions: '收起推荐',
  reply: '回复', replyingTo: message => `回复 ${message}`, cancelReply: '取消回复',
  missingThreadRoot: '话题原消息在更早的历史中', recipient: '发送给', groupLeader: '群组负责人',
  sentToBot: '已发消息给', receivedFromBot: '消息来自',
  anchors: '消息定位', jumpToMessage: preview => `定位到：${preview}`,
  newerHistory: '加载后续消息', closeAnchors: '关闭',
  connectorDeviceHint: '复制一次性设备码，并在授权页确认登录。授权完成后会自动保存凭据。',
  connectorManagedHint: '打开授权页并在浏览器中确认登录，完成后会自动检测。',
  connectorManagedCodeHint: '打开授权页完成登录，把页面显示的验证码粘贴到下方提交。',
  connectorManualHint: '请让助手协助完成登录并保存凭据，然后在这里检查连接状态。',
  connectorCopyCodeAndOpen: '复制设备码并打开授权页', connectorOpenLogin: '打开授权页', connectorReopenLogin: '重新打开授权页',
  connectorConfirmDone: '我已完成授权', connectorChecking: '检查中…', connectorWaitingBrowser: '等待浏览器确认授权…',
  connectorCodePlaceholder: '粘贴授权页显示的验证码…', connectorSubmitCode: '提交验证码', connectorSubmitting: '验证中…',
  connectorSaveSecrets: '保存并验证', connectorSaving: '保存中…',
  connectorSecretsRequired: fields => `请填写必填项：${fields}`,
  connectorCodeRequired: '请先输入授权页显示的验证码。',
  connectorCodeRejected: '验证码无效或已过期，请核对后重试。',
  connectorStillWaiting: '尚未检测到授权完成，请在打开的页面完成确认后再试。',
  connectorVerifyFailed: '凭据校验未通过，请检查后重试。',
  connectorHelpLink: '获取方式',
  connectorStatus: status => ({
    configured: '配置已保存', authorization_required: '需要授权', pending: '等待授权',
    applying: '当前轮次结束后可生效', connected: '已连接', verification_failed: '连接验证失败',
    failed: '授权失败', expired: '授权已过期', cancelled: '已取消', disconnected: '已断开', superseded: '已替换',
  })[status] ?? status,
};

export function uiLabels(labels?: Partial<BotUILabels>): BotUILabels & GroupUILabels & AnchorUILabels & SubagentUILabels & ConnectorUILabels {
  return { ...botUIEnglish, ...labels };
}

interface AttachmentDisplay { id: string; name: string; size?: number }
export type BotComposerAttachment = AttachmentDisplay & (
  | { status: 'ready'; attachment: BotAttachment }
  | { status: 'uploading'; attachment?: never }
  | { status: 'failed'; error?: string; attachment?: never }
);

/** Resolve only when the host has actually copied the text; reject on failure. */
export type BotCopyHandler = (text: string) => void | Promise<void>;
export interface BotMessageRenderers {
  renderText?: (text: string, message: BotMessage) => ReactNode;
  /** Return undefined to render the interactive SDK question. */
  renderQuestionRecord?: (part: Extract<BotMessagePart, { type: 'question' }>, message: BotMessage) => ReactNode;
  markdownComponents?: Components;
  renderTool?: (part: Extract<BotMessagePart, { type: 'tool' }>) => ReactNode;
  renderAttachments?: (parts: readonly Extract<BotMessagePart, { type: 'image' | 'document' }>[]) => ReactNode;
  renderAttachment?: (part: Extract<BotMessagePart, { type: 'image' | 'document' }>) => ReactNode;
  onCopy?: BotCopyHandler;
  renderConnector?: (card: BotConnectorCard) => ReactNode;
  onAuthorizeConnector?: (card: BotConnectorCard, message?: BotMessage) => Promise<void>;
  /** Resolve with the server status when available; a non-connected status keeps the card open with guidance. */
  onFinishConnector?: (
    card: BotConnectorCard,
    cancel?: boolean,
    message?: BotMessage,
    options?: { verificationCode?: string },
  ) => Promise<BotConnectorStatus | void>;
  /** Load the pending card's interaction. Required for CLI cards (device code, managed login, secret form). */
  onLoadConnectorAction?: (card: BotConnectorCard, message?: BotMessage) => Promise<BotConnectorCardAction | undefined>;
  /** Save `secret_env/v1` values directly to the Vault. */
  onSubmitConnectorSecrets?: (
    card: BotConnectorCard,
    secrets: Readonly<Record<string, string>>,
    message?: BotMessage,
  ) => Promise<BotConnectorStatus | void>;
  /** Host clipboard for device codes. Defaults to `navigator.clipboard`. */
  onCopyConnectorCode?: BotCopyHandler;
  onAnswerQuestion?: (
    questionId: string,
    answer: string,
    message?: BotMessage,
    detail?: BotQuestionAnswerOptions,
  ) => Promise<void>;
  onDownloadFile?: (id: string, filename: string, message?: BotMessage) => Promise<void>;
  peekMediaPreview?: (id: string) => CachedMediaPreview | undefined;
  onLoadMediaPreview?: (id: string, options?: RequestOptions) => Promise<CachedMediaPreview | null>;
  onOpenMediaUrl?: (id: string, options?: RequestOptions) => Promise<BotFileDownloadUrl | undefined>;
}
