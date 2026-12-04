/**
 * Compliance report core: the pure part of report generation, shared by the browser exporter
 * (complianceExporter.js) and the collector's compliance_generate_report tool
 * (services/collector/lib/complianceReportBuilder.js). No fetch, no storage, no browser APIs:
 * given envelopes it filters, redacts, samples and formats. Imports carry explicit .js extensions
 * so plain Node ESM (the collector container) resolves them as well as Vite does.
 */

import { formatSOC2Report } from './formatters/soc2Formatter.js'
import { formatHIPAAReport } from './formatters/hipaaFormatter.js'
import { formatGDPRReport } from './formatters/gdprFormatter.js'
import { formatISO27001Report } from './formatters/iso27001Formatter.js'
import { formatEUAIActReport } from './formatters/euAiActFormatter.js'
import { formatISO42001Report } from './formatters/iso42001Formatter.js'
import { formatNISTAIRMFReport } from './formatters/nistAiRmfFormatter.js'

// CRP-AU-3: Compliance-relevant intent prefixes (exclude fleet ops noise)
export const COMPLIANCE_INTENT_PREFIXES = [
  'quox.chat.',        // User-AI interactions — the core decision trail
  'quox.flow.',        // Workflow execution decisions
  'quox.agent.message', // Agent delegation/responses
  'aocl.',             // AOCL layer processing evidence
]

export function isComplianceRelevant(envelope) {
  const intent = envelope.intent || ''
  if (COMPLIANCE_INTENT_PREFIXES.some(p => intent.startsWith(p))) return true
  if (envelope.type === 'error') return true  // Keep errors for incident detection
  return false
}

// IP pattern for redaction
const IP_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?::\d+)?\b/g

/**
 * Redact sensitive content from envelope before including in compliance reports.
 * Strips: internal metadata (_synced, _synced_at, _synced_status), internal IPs,
 * raw user prompts (truncated), API keys, hostnames.
 */
export function redactEnvelope(envelope) {
  const clean = { ...envelope }

  // Strip internal sync metadata
  delete clean._synced
  delete clean._synced_at
  delete clean._synced_status
  delete clean._id

  // Redact payload content
  if (clean.payload && typeof clean.payload === 'object') {
    const p = { ...clean.payload }

    // Strip raw prompts and responses (keep only length)
    if (typeof p.text === 'string' && p.text.length > 100) {
      p.text = `[${p.text.length} chars redacted]`
    }
    if (typeof p.prompt === 'string' && p.prompt.length > 100) {
      p.prompt = `[${p.prompt.length} chars redacted]`
    }
    if (typeof p.response === 'string' && p.response.length > 100) {
      p.response = `[${p.response.length} chars redacted]`
    }
    if (typeof p.message === 'string' && p.message.length > 200) {
      p.message = p.message.substring(0, 100) + `... [${p.message.length} chars, truncated]`
    }

    // Strip secrets
    delete p.api_key
    delete p.token
    delete p.password
    delete p.authorization

    // Redact internal IPs from string fields
    for (const key of Object.keys(p)) {
      if (typeof p[key] === 'string') {
        p[key] = p[key].replace(IP_PATTERN, '[INTERNAL_IP]')
      }
    }

    clean.payload = p
  }

  // Redact IPs from top-level string fields
  if (typeof clean.from === 'string') clean.from = clean.from.replace(IP_PATTERN, '[INTERNAL_IP]')
  if (typeof clean.to === 'string') clean.to = clean.to.replace(IP_PATTERN, '[INTERNAL_IP]')

  return clean
}

/**
 * Select a random sample from an array
 */
export function selectRandomSample(arr, size) {
  if (arr.length <= size) return arr
  const shuffled = [...arr].sort(() => 0.5 - Math.random())
  return shuffled.slice(0, size)
}

/**
 * Which envelopes a report samples as evidence traces. Task/result envelopes, plus the decision-record
 * events every chat turn and AOCL run writes: on a live instance those are all type "event"
 * (quox.chat.success, aocl.run.complete), so a task/result-only sample was empty (QUOXON 2026-11-06).
 */
export function isSampleableTrace(e) {
  const intent = (e && e.intent) || ''
  return e.type === 'task' || e.type === 'result' || intent.startsWith('quox.chat.') || intent.startsWith('aocl.run.')
}

/**
 * Build the traceData a formatter reads from raw (decrypted) envelopes.
 * conversations, stats and voltEvidence are supplied by the caller (they come from different stores).
 */
export function buildTraceData(rawEnvelopes, { conversations = [], stats = {}, voltEvidence = null, sampleSize = 50 } = {}) {
  const envelopes = (rawEnvelopes || []).filter(isComplianceRelevant).map(redactEnvelope)
  const layerEvents = envelopes.filter(e =>
    e.intent?.startsWith('aocl.layer.') || e.intent?.startsWith('aocl.run.')
  )
  const sampleTraces = selectRandomSample(envelopes.filter(isSampleableTrace), sampleSize)
  const layerSamples = {}
  const layerTypes = ['L0', 'L2', 'L3', 'L5', 'L7', 'L8', 'L9', 'L10']
  for (const layer of layerTypes) {
    const layerEvts = layerEvents.filter(e =>
      e.payload?.layer === layer || e.intent?.includes(layer.toLowerCase())
    )
    layerSamples[layer] = selectRandomSample(layerEvts, 5)
  }
  const policyDecisions = layerEvents.filter(e =>
    e.payload?.layer === 'L3' || e.intent?.includes('policy')
  )
  return { envelopes, layerEvents, conversations, stats, sampleTraces, layerSamples, policyDecisions, voltEvidence }
}

/**
 * Format-specific report generation (the switch the exporter used to hold).
 */
export function formatComplianceReport(format, traceData, period, baseReport) {
  switch (format) {
    case 'soc2':
      return formatSOC2Report(traceData, period, baseReport)
    case 'hipaa':
      return formatHIPAAReport(traceData, period, baseReport)
    case 'gdpr':
      return formatGDPRReport(traceData, period, baseReport)
    case 'iso27001':
      return formatISO27001Report(traceData, period, baseReport)
    case 'euAiAct':
    case 'eu-ai-act':
      return formatEUAIActReport(traceData, period, baseReport)
    case 'iso42001':
      return formatISO42001Report(traceData, period, baseReport)
    case 'nistAiRmf':
    case 'nist-ai-rmf':
      return formatNISTAIRMFReport(traceData, period, baseReport)
    case 'json':
    default:
      return {
        ...baseReport,
        data: {
          envelopes: traceData.envelopes,
          layerEvents: traceData.layerEvents,
          conversations: traceData.conversations
        }
      }
  }
}
