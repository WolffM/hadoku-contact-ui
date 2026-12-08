/**
 * Storage layer exports
 */

export {
  type StoredSubmission,
  type CreateSubmissionParams,
  type SubmissionStats,
  type FilteredReason,
  type SubmissionFilter,
  type MailboxCount,
  MAX_FILTER_MAILBOXES,
  createSubmission,
  adoptSubmissionForResendId,
  listSubmissions,
  getMailboxCounts,
  getSubmissionById,
  updateSubmissionStatus,
  setSubmissionSubject,
  deleteSubmission,
  restoreSubmission,
  purgeOldDeletedSubmissions,
  trashExpiredMail,
  purgeOldSpamSubmissions,
  releaseQuarantinedSubmissions,
  getSubmissionStats
} from './submissions'

export {
  type ReclassifyResult,
  getMailRules,
  upsertMailRule,
  deleteMailRule,
  categoryFor,
  reclassifyMail,
  setMailCategory
} from './mail-rules'

export { type ExportPage, type ExportQuery, BadExportCursor, exportSubmissions } from './export'

export {
  type BlockKind,
  type BlocklistEntry,
  domainOf,
  normalizeBlockPattern,
  findBlockRule,
  getAllBlocklistEntries,
  addToBlocklist,
  applyBlockToExistingMail,
  removeFromBlocklist,
  restoreBlockedMail
} from './blocklist'

export {
  type InboundSource,
  type InboundOutcome,
  type InboundLedgerEntry,
  recordInboundEmail,
  getSeenEmailIds,
  getLedgerEntry
} from './inbound-ledger'

export {
  type WhitelistEntry,
  isEmailWhitelisted,
  addToWhitelist,
  removeFromWhitelist,
  getAllWhitelistedEmails
} from './whitelist'

export {
  type AppointmentConfig,
  type StoredAppointment,
  type CreateAppointmentParams,
  toBookingWindow,
  parseIntList,
  getAppointmentConfig,
  updateAppointmentConfig,
  createAppointment,
  isRangeAvailable,
  getBookedIntervalsInRange,
  overlapsBooked,
  type BookedInterval,
  getAppointmentsByDate,
  getAppointmentsBySubmissionIds,
  getAllAppointments,
  getAppointmentById,
  updateAppointmentStatus,
  recordConfirmationSent,
  applyConfirmationStatus,
  CONFIRMATION_STATUSES,
  type ConfirmationStatus
} from './appointments'

export {
  type EmailTemplate,
  type ChatbotPrompt,
  type TemplateVersion,
  getEmailTemplate,
  getChatbotPrompt,
  listEmailTemplates,
  upsertEmailTemplate,
  deleteEmailTemplate,
  getTemplateVersionHistory
} from './templates'

export { type DatabaseSize, getDatabaseSize } from './database'

export {
  type MailfeedMessage,
  type MailfeedPage,
  type MailfeedQuery,
  encodeCursor,
  decodeCursor,
  splitStoredMessage,
  queryMailfeed
} from './mailfeed'
