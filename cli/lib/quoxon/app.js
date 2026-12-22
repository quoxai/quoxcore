/**
 * QUOXON app: composer + live turn. State lives in refs updated synchronously
 * (so a stdin chunk carrying several keys applies in order) and mirrored into
 * React state for rendering.
 */
import React from 'react';
import { Box, Static, Text, measureElement, useApp, useStdin, useStdout } from 'ink';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, writeSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir, hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { bufferReducer, initialBuffer, sanitizeForSend, wordAt, selection, selectedText, atVisualEdge, graphemes } from './textBuffer.js';
import { MOUSE_ON, MOUSE_OFF, DSR, DOUBLE_MS, DSR_TIMEOUT_MS, mouseOnNote, lineAt, MOUSE_HINT, screenHit, classifyClick, composerIndexAt } from './mouse.js';
import { parseChunk, initialKeyState, flushDangling, hasDangling, PASTE_ON, PASTE_OFF, PASTE_DANGLING_MS } from './keys.js';
import { isHeldFromBulk, heldReason } from './bulkRisk.js';
import { isDestructive, destructiveObject } from './destructive.js';
import { batchFor, batchModel, batchLabel, collapseArrivals } from './approvalBatch.js';
import { walkCard, walkReply, walkNotYesNo, walkNoCatch, walkSummary, parseDecision, matchesAgent, filterPredicate, approvalRow, approvalDetail, isDecision, slotPostedByServer, approvalAsWalkItem, parseAnswer, parsePairs, needsPin, optionShown } from './approvalsView.js';
import { createAutoOpen, noteArrivals, openDecision, takeQueue, strayAnswer, parseApprovalsArg, autoOn, APPROVALS_OPTIONS, TYPING_PAUSE_MS } from './autoOpen.js';
import { createOrgOffer, pickOrgOffer, markOrgOffered, orgOfferAskText, orgOfferDeclinedNote } from './orgSwitchOffer.js';
import { dividerLive, GREEN_MS, RED_MS } from './dividerAocl.js';
import { reduce, initialState, approvalResultOutcome, approvalKeyAllowed, groupApprovals, orderApprovals, otherSessionsCount, isPrivileged, approvalSourceLabel, approvalWhat, describeInboxItem, textGate, consentOf, isSelfApprovalRefused } from './events.js';
import { turnTokens } from './indicator.js';
import {
  Composer, RingComposer, composerTarget, Pending, ApprovalCard, approvalHidden, hiddenWords, BatchCard, LoopCardView, AskCard, StatusLine, RowsBar, NotifyBar, Working, HistoryItem, liveRows, Intro, Roster, WaitingNotice, historyGap, INTRO_FRAMES, introAnimates, describeActivity, clampCols, clip, COLORS, revealTimingFor
, endsInRule, approvalsPollStale, noteRows } from './render.js';
import { c, mono, isLight, whole } from './theme.js';
import { safeForeignText } from './foreignText.js';
/** AS-20: a compact sessions row is made safe like whole() but keeps its padding (names sit in one column). */
const rowLine = (s) => safeForeignText(s).replace(/\s*\n\s*/g, ' ');
import { strayCardAnswer, strayQuestion, alreadyQueued } from './stray.js';
import { findEntry, findCommandEntry, helpModel, nearestCommands, joinWrappedSlash, commandNames, REGISTRY, visibleRegistry, setExtEntries } from './commands.js';
import { osc52, pickCopy } from './copy.js';
import { logicalCopy, copySources, copiedNote } from './selectCopy.js';
import { ALT_ON, ALT_OFF, WHEEL_STEP, paintView, viewIndex, clampOffset, footerText, rings, BELL } from './scrollView.js';
import { detectSlotAgent } from './context.js';
import { rulesContext, rulesLabel, rulesLines } from './rules.js';
import { resolveCliSlash, resolveCliGroupHelp } from './slash/cliCommand.js';
import { parseProposalsArg, pickShown, itemMenu, menuLines, actionHit, rewriteCliNumber, helpLines as proposalsHelpLines, fitLines, deferDefault, LIST_MAX_AGE_MS as PROPOSALS_LIST_MAX_AGE_MS, draftStart, draftPrompt, draftAnswer } from './proposalsTui.js'; // QINTEL: numbered /proposals
import { parseBang, quoxArgv, needsTerminal, ttyFailure, runBang, footer as bangFooter, truncNote as bangTruncNote, shareText, withShared, cleanOutput, DEFAULT_TIMEOUT_MS } from './bang.js';
import { startupWhatsNew, listWhatsNew, unseenEntries, seenRecord, tryText, LIST_DEFAULT, unseenCommands, seenAfter, startupCommandLine, startupEnabled } from './whatsnew.js';
import { nextTip, normaliseMode, tipSettingsReply, tipsReply, DEFAULT_MODE, TIPS, tryCommand, tipText } from './tips.js';
import { findSkill, skillRows, skillDetail, skillPrompt } from './skills.js';
import { createScreenContext } from './screenContext.js';
import { parseSlotAttach } from './slotAttach.js';
import { askText, askQuestion, askAnswer, askChatMessage, settledAskLine, settledAskTone, askOutcomeOf, isAskClarification, askClock } from './ask.js';
import { objectiveFromEvent, objectiveAskText, objectiveStartedNote, objectiveWatchLine, objectiveFailedNote, watchObjective } from './objectiveOffer.js';
import { createHandoffStreak, handoffBiggerAskText, handoffFromEvent, handoffAskText, handoffAnsweredNote, handoffSupersededNote, handoffSkippedNote, handBackFromEvent, handBackNote } from './handoffOffer.js';
import * as selfUpdate from '../core/selfUpdate.js';
import { parseDone, todoDoneLine, parseTodo, todoAddedLine, todoBoardText, numberBoard, resolveRef, todoMovedLine } from './slash/todoCmd.js';
import { budgetListText, budgetDetailText } from './slash/budgetCmd.js';
import { sameRunResend, runRequest, cleanRunWhy, runAnswer, runCardKeys, handOverRun, runFooter, runDanger, runCmdProblem, defaultRunCapture, readRunScript, runScriptCheck, RUN_TTL_MS, ownerOnlyLine, neverCapture, runLastsNote } from './slotRun.js';
import { claimAndRun, windowInfo, commandHashOf } from './ownerRunClaim.js';
import { startBgRun, readRunLog, elapsedText } from './bgRun.js';
import { profileChooserRows, liveApi, switchAskLine, startupSwitchAskLine, slotCreateAskLine, loginRunRequest, okProfileName } from './profileSwitch.js';
import { attachLines, sessionLines } from './rosterSessions.js';
import { rosterView, peekLines, selectRows, fromApproval, backgroundAlerts, isExpired, applyProgress } from './roster.js';
import { windowIdle, rosterTickMs, rosterDue, pollDue, IDLE_AFTER_MS } from './idle.js';
import { uncheckedRefusal } from './slotRun.js'; // AS-24: the unchecked-file refusal, said once
import { runObjectCommand } from './objects/index.js';
import { runEvidenceCommand } from './slash/evidenceCmd.js';
import { peekLines as peekIdLines } from '../core/peek.js';
import { turnsFromItems, asideNoteText } from './asideView.js';
import { createOculusLane, oculusMention, askOculusOnce, oculusShareText, OCULUS_FWD_ON, OCULUS_FWD_MAX_FAILS } from './oculusLane.js';
import { createMentionCache, loadMentions, receiptMentions } from './mentions.js';
const OBJECT_CMDS = new Set(['/skills', '/agents', '/workflow', '/crystal', '/memory', '/rules', '/proof', '/reconcile', '/fleet', '/prove', '/replay', '/health', '/core']);
import { intentHint, sessionsIntent, progressIntent, rallyIntent, remindIntent } from './intent.js';
import { parseSendAt, formatSendAt } from '../core/sendAt.js';
import { observerLines } from './observers.js';
import { parseWatchArgs, oculusOn, oculusOff, readOculusWatch, watchStatusLine } from '../core/oculusWatch.js';
import { runWithSpinner, spinnerVerb } from './slashSpinner.js';
import { parseMail, mailTable, mailDetail, noMailboxLines, mailNewestFirst, MAIL_USAGE } from './mailView.js';
import { parseSignal, overviewLines, itemsLines, ideasLines, itemDetailLines, signalHelpLines, signalErrorLine, signalLateLines, signalReplyLate, SIGNAL_USAGE, SIGNAL_ITEMS_LIMIT, SIGNAL_LIST_MAX_AGE_MS } from './signalView.js'; // SIGNAL /signal
import { parseIncident, openIncidents, incidentTable, incidentDetail, incidentByNumber, tuiCmd as incidentCmd, INCIDENT_USAGE } from './incidentsView.js';
import { afterClaimLine, afterAssignLines } from '../core/incidentFlow.js';
import { inboxBarText, arrivals, loadSeen, withSeen, arrivalLine, inboxTable, announceFresh, activeMutes, mutesLines, inboxDetail, parseInbox, INBOX_USAGE, newestFirst, unreadItems, readItems, isApprovalItem, isMuted, isUnread, INBOX_PAGE, pageOfItem, numberOf, pagingLine } from './inboxView.js';
import { devObserverOn, DEV_OBSERVER_REFUSAL } from './devObserver.js';
import { isWebPty, SHELL_REFUSED } from './webPty.js';
import { stallSummary, stallBlock, splitStalls, restQuestion, permissionOffer, promptAges, stallNeedsYouLines, NEEDS_YOU } from './stallWalk.js'; // CLI-QUOXON-13
import { restoreCmd } from './slash/restoreCmd.js'; // QUOXON restore (owner 2026-11-16)
import { rebootAnswer } from '../core/restoreRecord.js'; // AS-18: the once-per-boot offer's y / pick / n
import { progressReportLines, parseProgressArgs } from './slash/sessionsCmd.js'; // QUOXIDENTITY AS-20
import { gatherStalls, quietMinOf, stallReportLines, QUIET_DEFAULT as STALL_QUIET_DEFAULT } from '../core/sessionStalls.js';
import { parseSessionsVerb, sessionsTypeWords, looseSessionName, stallsLines, peekLines as sessionPeekLines, sessionTarget, attachPlan, killLines, startLines, startAsk, parseStartArgs, startAskText, startUpLines, restartAskOf, restartUpLines, readNativeAsync, sessionActRefusal, SAFE_NAME, unsafeNameLine, sessionsCarry, parseSessionsCarry, sessionsSwitchQuestion } from './slash/sessionsCmd.js'; // QUOXIDENTITY AS-5
import { programOf as sessionProgramOf } from '../core/governedSession.js'; // AS-6: the witness kind (claude|codex|other)
import { resolveMessageTarget, resolveSessionName, resolveLooseSession, gatherLocal, withTimeout, LOOKUP_TIMEOUT_MS } from '../core/sessionResolve.js';
import { applyFooter, sessionExitCommand } from '../core/sessionFooter.js'; // AS-6
import { readTmuxVersion, popupFailed } from '../core/attachHandover.js'; // AS-28
import { mindLines, mindErrorLines, mindHelpLines, MIND_HELP_ARGS } from './mind.js';
import { packageVersion } from './welcome.js';
import { feedbackPayload, feedbackPreview } from './feedback.js';
import { vetSuggestion, namedCommand } from './suggestCommand.js';
import { modeReply, normMode, PLAN_GO, MODES, MODE_ROWS } from './mode.js'; // PLAN MODE (owner 2026-10-16)
import { echoLine } from './echo.js';
import { inviteText, cleanName, loadNames, saveName, pickNamed, matchAgent, uniqueSquash, resolveSayTarget, addressLabel, sayMissText, looksLikeAddress, sayWhoText, parseTarget, nearest, listFailure, slotsTable, detachNotice, statusAgent } from './session.js';
import { pushHistory } from './promptHistory.js';
import { secretKinds, redactSecrets } from './secretShape.js';
import { termRows, liveCols } from './term.js';
import { cardTallerThanScreen } from './objects/view.js';
import { createConnectController, connectionLines, connectOfferFor, looksLikeKey, keyWarning, providerFor, parseOllamaArg, connectOllamaFlow, ollamaModelRows, connectCompatFlow, compatModelRows, confirmLanAllow } from './connect.js';
import { ConnectCard } from './connectCard.js';
import { cmd as mark } from './palette.js';
import { createLoginController, LoginCard, SIGNED_OUT_LINE, signedOutCard, isSessionDead } from './signin.js';
const WALK_PAUSED_LINE = "Answering paused: you're signed out. Sign in with /login and the card comes back.";
import { createStepUp } from './slash/stepUp.js';
import { StepUpCard, PresentBar } from './slash/stepUpCard.js';
import { createStepUpCmds, declinedText } from './slash/stepUpCmds.js';
import { createConfirm } from './slash/confirm.js';
import { isConsentError, consentHintLines, consentStatusLines } from './consent.js';
import { CHOICES, modelLines, selectModel, selectOllamaModel, selectCompatModel, adoptAfterConnect, selectDiscoveredModel, selectSubscriptionModel, limitedOffer, modelLabel, fallbackNote, streamFields, normChoice } from './model.js';
import { humanSessionLines, compactSessionLines, restingRows, restingLines, nativeLive, applyNative, annotateLastActive, OFF_MAX, OFF_DAYS, isUnreachable, localIndex, mergeLocalRows, LOCAL_ONLY_LINE, NOT_READ_NOTE, viewTypes } from '../core/sessionsOverview.js';
import { loadTypeContext, readTypeOverrides, filterIndexByTypes } from '../core/sessionsTypes.js'; // QUOXIDENTITY AS-22: session types
import { lastActiveFor } from '../core/sessionLastActive.js';
import { numberLines, attachPicker, parsePickArg, pickTarget, pickedLine, literalHint, WHICH_ONE } from '../core/sessionsPick.js'; // AS-5: pick a session by its row number
import { resolutionFromItem } from '../core/inboxResolution.js';
import { activeLines, activeRows } from '../core/activeSummary.js';
import { capabilityLines, offerFor, findCapability } from './capabilities.js';
import { anyProviderConnected, NO_AI_CARD, NO_AI_STATUS, asksAddHost, asksWatchHosts, addHostLines } from './noai.js';
import { DragonLive, playDragon, dragonActive, resetDragon, clipRoom, flyRoom } from './qmotion.js';
import { AUTOPLAY, AUTOPLAY_REQUEST, AUTOPLAY_PROOF, typingPlan } from './demo.autoplay.js';
import { motionLevel, levelFeatures, ignitionGlow, normaliseLevel } from './motion/level.js';
import { CLIPS as DRAGON_CLIPS } from './qdragonScenes.js';
import { DRAGON_USAGE, DRAGON_EXPLAINS, DRAGON_ANSWERS, NOTHING_TO_EXPLAIN, ASK_PROMPT, WAKE_MS, explainPrompt, askPrompt, lastOutput, parseDragonArg, sourceLines } from './dragonModes.js';
import { SleepScreen, DragonTalk, FlyLive } from './dragonView.js';
import { FLY_PASS_MS, FLY_STILL_MS } from './qdragonFly.js';
import { createSound } from './sound/index.js';
import { createPalette } from './slash/paletteController.js';
import { capabilityMap } from './slash/palette.js';
import { bumpUse, USE_SETTING } from './slash/useCounts.js';
import { subOf } from './slash/subcommands.js';
import { createArgSources } from './slash/argSources.js';
import { runBroadcast, runAck, parsePokeArgs, slotNames } from './slash/broadcastRun.js';
import { parseBroadcastText } from './slash/broadcast.js';
import { isOwnBroadcast } from './ownBroadcast.js';
import { orgLabel, isOrgId } from './orgLabel.js';
import { enrichPlanItem } from './planSteps.js';
import { parseRoomSend, roomName, roomLine, senderName, parseAtSend, senderLabel, slotLine, slotOfHolder, withSenderSlot, decodeEntities, fileMessage, prepareFile, createSlotListener, createReplyWatches, isHolderLine, loadLastSlot, saveLastSlot, presenceLine, reattachSlowLine, slotCursorOf } from './slotChat.js';
import { FEED_REPLAY_N, loadFeedCursor, saveFeedCursor, splitFeed } from './feedRestore.js';
import { homedir as osHome } from 'node:os';
import { createRowCmd } from './slash/rowCmd.js';
import { createKillerCmds } from './slash/killer.js';
import { createUndoWish } from './slash/undoWish.js';
import { createHatWalk } from './slash/hatWalk.js';
import { createRowEngine, runShell } from './rows.js';
import { qpeCommand, qpeRowsSetting, qpeDetailCmd, QPE_GRID } from './slash/qpeCmd.js';
import { deckOffer, runDeckOffer, declineText } from './deckLazy.js';
import { createExtensionHost, pickDraft as deckPickDraft, readExtList, extSetEnabled, extAdd, panelKeyName } from './extensions.js';
import { createLoopCards, rowsWithoutLoopCards } from './loopCards.js';
import { initLoop, applySnapshot as applyLoopSnapshot, cardLines } from './loopCard.js';
import { createCompanionController, companionCommand, DragonCompanionLive, takeGreeting, detachGreeting } from './dragonCompanion.js';
import { dragonForAgent, motionPolicy } from '../dragon/select.js';
import { delegationDragonOn, markDelegationDragon, delegationDragonsFull } from './delegationDragon.js';
import { DragonDelegationStage, STAGE_IDLE, stageShrinkHold, stagePlan, stageReserve, stageClips, stageSync, stageTap, stagePhase, markDelegationStage } from './delegationStage.js';
import { SAVER_RESTORE, pantheonOrder, saverGate, saverSlot, saverExit, saverAlerts, saverPaint, saverCaption, saverDemand, pantheonFrame } from './screensaver.js';
import { artColour } from '../dragon/colour.js';
import { createDragonJobs } from '../dragon/jobs.js';
import { createModelCmd } from './slash/modelCmd.js';
import { createChallengeCmd } from './slash/challenge.js';
import { createSpawnCmd } from './slash/spawn.js';
import { normPrefs, parseModelSub, label as favLabel } from './modelPrefs.js';
import { ListView } from './slash/listView.js';
import { createLedger, costModel } from './slash/ledger.js';
import { statusModel, contextModel, doctorModel, chatChecks, modelText } from './slash/panels.js';
import { parseAgentsArgs, filterAgents, agentPickerRow, toolLines, whichReply, looseCommand, attachRoutesToAgents } from './slash/agents.js';
import { createPicker } from './slash/picker.js';
import { resumeRows, pickerRow, matchConversation, turnsToHistory, cleanTitle, titleFromTurns } from './slash/resume.js';
import { settingsList, applySettings, configRows, cycle, OBSERVE_SETTING, OBSERVE_DEFAULT_SLOT } from './slash/settings.js';
import { maskForRelay } from './relayMask.js';
import { countdownLine } from './countdownLine.js';
import { saveUnsent, takeUnsent, UNSENT_RESTORED_LINE } from './unsentSend.js';
import { saveRestartHistory, takeRestartHistory, RESTARTED_DIVIDER } from './restartHistory.js';
import { createSessionLogger, sessionLogKeyOf, stableSessionLogKey, lineOfItem, itemOfLine, SESSION_LOG_DIVIDER } from './sessionLog.js';
import { startBuildWatch, DIFFERENT_NOTICE, waitForHealthy, SERVER_WAIT_EVERY_MS, SERVER_WAIT_MAX_MS, RESTART_ATTACH_NONE } from './slash/restart.js';
import { dashboardLines } from './slash/dashboard.js';
import { supportsHyperlinks, Markdown, markdownRows, wrapRows } from './markdown.js';
import { compactResult, compactError, contextFacts, compactShowLines, parseCompactArg, slotCompactLines, COMPACT_USAGE } from './slash/compact.js';
import { intentPanel } from './intent.js';
import { awayDue, parseSince } from './away.js';
import { parseSlashArgs as parseCallMeSlashArgs, statusLines as callMeStatusLines } from '../core/callMe.js';
import { parseDndArgs, untilEpoch, sleepIntent, afkMeansSleep, newCollected, morningLines, sinceLines, isIncident, waitingCount, DND_NOTE } from './dnd.js';
import { waitingNow, barWaiting, scopeRefreshDue, pendingRunsForMe, approvalsForMe, notYoursToDecide } from './waiting.js';
import { sitrepData } from './objects/sitrep.js';
import { mirrorErrorNote } from './objects/mirror.js';
import { launchEgg } from './egg.js';
import { INTRO_MS } from './qart.js';
import { Clock, FRAME_MS, SECOND_MS, motionAllowed, createFrames } from './motion/clock.js';
import { FrameContext, useFrame } from './motion/frame.js';
import { ringMode, ringAnimating } from './motion/ring.js';
import { TIMING, revealSpan } from './motion/reveal.js';
import { matchOrg, orgLines, orgRows, orgCandidates } from './orgSwitch.js';
import { INSTALL_TOOLS, SUGGEST_LINE, planLine, offerQuestion, runInstall, missingTools } from './installCli.js';
import { parseClaudeArg, CLAUDE_USAGE, CLAUDE_LOGIN_SLASH, CLAUDE_SWITCH_EXTRA, statusLines as claudeStatusLines, startLines as claudeStartLines, finishLines as claudeFinishLines, refusalText as claudeRefusal, claudeHintFor, limitedHintLine, followPendingStart as claudeFollowPending, CLAUDE_PENDING_LINE, CLAUDE_STILL_STARTING_LINE } from './claudeLogin.js';
import { matchHat, hatLines, hatChoices, isPrivileged as hatIsPrivileged, mintConversationId } from './hatSwitch.js';
import { slotOutbox, isConnectivityFailure, queuedLine, sentLine, fullLine } from './slotOutbox.js';
import { isServerDown, waitForServer, SERVER_RESTARTING, explainTermination, RETRY_HINT, isResumeRetryable, RESUME_RETRY_DELAYS, RESUME_RECONNECTING, isTurnIdTaken, HELD_NOT_SHOWN } from './resend.js';
import { gripeFiledLine, gripeFailedLine, gripeQueuedFiledLine } from '../core/quoxglyph.js';
import { crossOrgTuiLines, mergeOthers } from '../core/crossOrgApprovals.js';
import { watchOnce, watchRefusal, WATCH_EVERY_DEFAULT } from '../core/sessionsWatch.js'; // quoxai/quox#1819 slice 2: /orchestrator
import { parseOrchestratorArgs } from './slash/orchestratorCmd.js';
import { parseRallyArgs, gatherRally, sendRally, rallyQuestion, rallyReport, readRallyState, rallyWindowLeft, rallyTooSoonLine, RALLY_STAGGER_MS, RALLY_STATE_PATH, AGENT_RALLY_REFUSAL } from '../core/sessionsRally.js'; // QUOXIDENTITY AS-19: /rally
import { approvalFacts, isCutText } from './approvalFacts.js'; // quox#2263: v re-reads a cut-off card's item for its whole command
const gripeLead = '📣 GRIPE │';

const h = React.createElement;
const BARE_COMMAND_WORDS = new Set(['clear', 'exit', 'quit', 'help', 'back', 'detach', 'restart', 'inbox', 'approvals']); // a message that is exactly one of these is offered as the command first
const PASTE_GUARD_MS = 40;
const READ_HELD_LINE = "↻ update ready · restarts when you're idle (Enter restarts now)"; // READING-HOLD: the auto restart waits while you read
const ASK_ECHO_MS = 1500; // TUI-INPUT: how long an Enter after a single-key ask answer is treated as the confirm habit
const MAX_ROSTER = 4;
const ESC_ESC_MS = 500;
const INTERRUPT_FALLBACK_MS = 8000;
const INTRO_FRAME_MS = 50; // intro frame period on the shared clock (the plan's length is INTRO_MS)
const HELD_WINDOW_MS = 1000; // a key seen this close before a card appears is treated as still held
const APPROVE_WORD = 'approve';
const CARD_GONE_MS = 400;


const STEER_OFF_NOTE = "This model can't take steering mid-turn; queued for next turn.";
const newTurnId = () => `QXN_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

export function openEditor(text) {
  if (isWebPty(process.env)) return null; // QUOXON web PTY: no $EDITOR on the server
  const dir = mkdtempSync(join(tmpdir(), 'quoxon-'));
  const file = join(dir, 'prompt.md');
  writeFileSync(file, text, 'utf8');
  const editor = process.env.VISUAL || process.env.EDITOR || 'vi';
  const r = spawnSync(editor, [file], { stdio: 'inherit' });
  let out = null;
  if (!r.error) out = readFileSync(file, 'utf8').replace(/\n+$/, '');
  try { unlinkSync(file); } catch { /* best-effort */ }
  return out;
}

export const friendlyError = (e, profile) =>
  (e?.status === 401 || /valid jwt|service key|unauthor/i.test(e?.message || ''))
    ? `Not signed in for chat on profile ${profile}. Run: quox login -p ${profile}` : (e?.message || String(e));

const byId = (id) => CHOICES.find(x => x.id === id) || null;
// the status line shows the new ask until the server answers
const NO_RAN = { provider: null, model: null, endpoint: null };
// /gripe keeps the newlines of what was pasted: the whole body goes into the issue, not a space-joined line.
const GRIPE_LINE = /^\/gripe!?(\s|$)/i;
const isOneLineCommand = (t) => t.startsWith('/') && (!t.includes('\n') || GRIPE_LINE.test(t));

export const INBOX_BAR_MAX_MS = 300000; // the bar never waits longer than this between reads
export const INBOX_BAR_READ = 10;      // the bar counts the latest 10 items, in the poll AND in /inbox (one basis: no '7 new' then '25 new')
export const INBOX_BAR_COST_X = 20;     // wait 20x the last read's duration (a 3s read -> 60s; a fast read keeps the poll cadence)

export function App({ slotAgent, notifyMs = 4000, resultPollMs = 3000, resultTimeoutMs = 120000, rosterMs = 15000, api: apiProp, profile: profileProp = 'default', org = null, version = '0.1.0', cwd = '', columns, demoLabel = null, verbose = 'on', mode = 'ask', editor = openEditor, introNote = null, animateIntro, earlyInput = null, startup = null, blocked: blockedProp = null, signedOut: signedOutProp = null, autoplay = null, rules = null, welcome = false, sessionName = null, invite = false, slotsAvailable = true, namesPath, transcript = null, modelChoice = null, resumeConversation = null, resume = null, restartSlot = null, restartAttach = null, restartDeclined = null, restartSessions = null, slotRetryDelays = [2000, 5000, 10000, 20000, 30000], resumeRetryDelays = RESUME_RETRY_DELAYS, onRestart = null, onDemo = null, healthRecheck = null, healthRecheckDelays = [5000, 10000, 20000, 40000, 60000], startupGraceMs = 60000, startupRetryMs = 3000, neverAnswered = false, onConnect = null, restartCheck = null, updater = null, startSha = null, buildWatch = startBuildWatch, autoRestartMs = null, restartCooloffMs = null, presenceRetryDelays = [2000, 5000, 10000, 20000, 30000, 60000], presencePollMs = 30000, ownerRunPollMs = null, serverRunsPollMs = 15000, autoIdleMs = null, autoTickMs = 1000, autoResumeMs = 3000, serverProbe = null, serverPollMs = SERVER_WAIT_EVERY_MS, serverWaitMs = SERVER_WAIT_MAX_MS, env = process.env, motion, motionStats = null, idleAfterMs = IDLE_AFTER_MS, away = null, tipStartup = false, whatsNewStartup = false, interactive, resendDelays = null, demoAuto = null, agentLogin: agentLoginProp = false, startupSwitchOffer = false, humanProfiles = [], switchProfile = null, loginCandidates = [], slotRecordPath = undefined, outboxPath = undefined, spawnStatePath = undefined, noReplyMs = 90000, replyWatchMs = 30 * 60 * 1000, historyStore = null, runSpawn = spawnSync, runCapture = defaultRunCapture, runBackground = startBgRun, runHandOverDelayMs = 60, mouseScreen = null, runNow = Date.now, signalTarget = process, reRaise = (sig) => process.kill(process.pid, sig), saverRestore = (s) => { try { writeSync(process.stdout.fd ?? 1, s); } catch { /* closed */ } }, whatsNewEntries = undefined, walkTtlMs = 1800000, localSessions = null, savedConversations = null, lookupTimeoutMs = LOOKUP_TIMEOUT_MS, feedCursorPath = undefined, unsentPath = null, restartHistory = null, restartHistoryPath = null, sessionLogKeyPath = null, restartSendCapMs = 120000, signInAskMs = 120000, signInReofferMs = 300000, watchStatePath = undefined, oculusWatchPath = undefined, orchestratorEveryMs = WATCH_EVERY_DEFAULT * 1000, bootNudge = null, restoreDeps = undefined, rebootCheck = null, rallyStatePath = RALLY_STATE_PATH, rallyStaggerMs = RALLY_STAGGER_MS, claudePollMs = 2000, claudePollMaxMs = 60000 }) {
  // Z2H: signed-out is ONE state (card at the top + /login), not scattered errors. While it holds, `blocked` is the
  // one-line answer, so chat, /connect and the digest/approvals pollers stay quiet instead of printing raw 401s.
  // PROFILE-SWITCH (owner 2026-10-16): the window's api is swappable in place (profileSwitch.js liveApi); `who` is the
  // profile this window switched to with a y or /profile (null = as launched). Same conversation, attach, slot, groups.
  const APX = React.useRef(null);
  if (!APX.current || APX.current.from !== apiProp) APX.current = { live: apiProp, from: apiProp };
  const APIP = React.useRef(null); APIP.current ??= liveApi(APX); const api = APIP.current;
  const [who, setWho] = React.useState(null);
  const profile = who?.profile ?? profileProp;
  const agentLogin = who ? who.agentLogin : agentLoginProp;
  const WHO = React.useRef(null); WHO.current = { profile, agentLogin };
  const [signedOut, setSignedOut] = React.useState(signedOutProp);
  const blocked = blockedProp || (signedOut ? SIGNED_OUT_LINE : null);
  const signedOutRef = React.useRef(null); signedOutRef.current = signedOut;
  const BL = React.useRef(null); BL.current = blocked; // effects/timers created at mount read the live value
  const { exit: inkExit } = useApp();
  const { stdin, setRawMode, isRawModeSupported } = useStdin();
  const { stdout } = useStdout();
  const [cols, setCols] = React.useState(clampCols(columns ?? ((stdout?.columns || 80) - 1)));
  const [, bump] = React.useState(0);
  // Every exit path goes through here: settle all in-flight katakana (Working word, drop-in reveals, sleep screen)
  // to plain text, let that frame paint, then unmount. Ink leaves its last frame in scrollback, so it must be plain.
  const exit = (afterMs = 0) => {
    const R0 = R.current;
    if (R0.exiting) return undefined;
    let extClosing = null;
    try { extClosing = DK.current?.unloadAll(); } catch { /* closing the deck never blocks exit */ } // async close() is awaited up to 500 ms
    R0.exiting = true; R0.sleep = null; R0.fly = null; R0.stage = STAGE_IDLE; // DRAGONS: the delegation stage never leaves an art frame in scrollback
    saverLeave(); // DRAGONS /screensaver: back on the main screen before Ink's last frame
    R0.bang?.run.kill(); // QUOXON-FW8: a running ! command is killed with us, never left behind
    resetDragon();
    bump(n => n + 1);
    return setTimeout(() => { Promise.resolve(extClosing).then(() => inkExit(), () => inkExit()); }, 60 + afterMs);
  };
  const [epoch, setEpoch] = React.useState(0);

  const introItem = { id: 'intro', kind: 'intro', text: `${version} · ${profile} · ${cwd}`, cols: clampCols(columns ?? ((process.stdout.columns || 80) - 1)) };
  // QUOXON-RESTART (owner 2026-11-17: "restart loses slot chat.... i was still reading that"): the previous window's
  // history snapshot (restartHistory.js), taken once at mount and shown before anything new, then one dim divider.
  const RH = React.useRef(undefined);
  if (RH.current === undefined) {
    const got = restartHistory ? takeRestartHistory(restartHistory, { profile }) : null;
    RH.current = got?.items?.length ? { conversationId: got.conversationId, items: [...got.items.map((it, i) => ({ ...it, id: `rh-${i}` })), { id: 'rh-divider', kind: 'note', text: RESTARTED_DIVIDER, tone: 'dim' }] } : null;
  }
  const introHistory = () => [...(RH.current?.items || []), introItem,
    ...(welcome ? [{ id: 'welcome', kind: 'welcome', version: packageVersion() }] : []),
    ...(demoLabel ? [{ id: 'demo', kind: 'note', text: demoLabel, tone: 'warn' }] : []),
    ...(signedOutProp ? [{ id: 'signedOut', kind: 'note', text: signedOutCard(profile, signedOutProp.reason), tone: 'error' }] : []),
    ...(introNote ? [{ id: 'introNote', kind: 'note', text: introNote, tone: 'warn' }] : []),
    ...(invite ? [{ id: 'invite', kind: 'note', text: inviteText({ slots: slotsAvailable }) }] : [])];
  // The animated intro lives in the live region (no flicker, nothing printed twice) and moves into
  // <Static> history once settled. Any keypress skips it; the composer is usable throughout.
  const introAnimating = animateIntro ?? introAnimates(stdout?.isTTY);
  // Motion (decorative animation) is decided once: a real terminal and no QUOX_REDUCED_MOTION / LITE. Colour
  // is a separate setting (NO_COLOR); one never implies the other.
  const motionOn = motion ?? motionAllowed(stdout?.isTTY);
  const isInteractive = interactive ?? Boolean(stdout?.isTTY); // /dragon sleep takes over the screen: a real terminal only, never piped or headless
  // Motion level (motion/level.js): read live, so a /config change applies at once. calm = everything above.
  const feats = () => levelFeatures(motionLevel(env));
  const introStart = React.useRef(Date.now());
  // Cinematic: Orbit & Lock on every launch, then the dragon greets you (open, look, wink). Launch egg: rarely the same
  // dragon greeting on other levels (egg.js decides once per launch; never reduced motion).
  const introDragon = React.useMemo(() => introAnimating && !mono() && (feats().introDragon || (animateIntro === undefined && feats().launchEgg && launchEgg({ tty: Boolean(stdout?.isTTY) }))), []);
  const introMs = INTRO_MS + (introDragon ? DRAGON_CLIPS.greeting.dur + 300 : 0);
  const introDone = React.useRef(!introAnimating);
  const finishIntro = () => {
    if (introDone.current) return;
    introDone.current = true;
    const intro = introHistory();
    S.current = { ...S.current, history: [...intro, ...S.current.history] };
    committedRef.current = intro.length; // the intro itself is already on screen; later items may still reveal
    bump(n => n + 1);
  };
  const finishIntroRef = React.useRef(finishIntro);
  finishIntroRef.current = finishIntro;

  const S = React.useRef(initialState({
    verbose,
    history: introAnimating ? [] : introHistory()
  }));
  const B = React.useRef(initialBuffer());
  // Drop-in reveals: history items enter <Static> only once their reveal has ended (at most ~1 s); until then
  // they render in the live region. committedRef = how many history items <Static> has been given.
  const committedRef = React.useRef(introAnimating ? 0 : S.current.history.length);
  const staticRef = React.useRef({ list: [], seen: 0, deferred: [], epoch: 0 }); // what <Static> was given: committed items in order, minus loop cards still running (they join when they settle)
  const fxRef = React.useRef(new Map()); // item id -> { at, timing, running, settleAt }
  const rosterSeen = React.useRef(new Map()); // roster row key -> first seen (ms)
  const K = React.useRef({ keys: initialKeyState(), lastKeyAt: null, lastKeyCh: null, lastDataAt: 0, lastPasteAt: 0, lastEscAt: 0, ctrlC: 0, guard: null, dismissed: new Set(), cardFocus: false, confirm: false, cardGoneAt: 0, typed: '', danglingTimer: null });
  const chromeRef = React.useRef(null);
  const chromeH = React.useRef(null);
  // TUI SESSION LOG (owner quox#2310): this window's chat lines go to the server's per-user log for its session key (the
  // session name, else a stable per-profile key on disk); a new window reads it back in full (sessionLog.js).
  const LOGR = React.useRef(undefined);
  if (LOGR.current === undefined) {
    const key = api.sessionLogAppend && api.sessionLogRead ? (sessionLogKeyOf(cleanName(sessionName)) || stableSessionLogKey(sessionLogKeyPath)) : null;
    LOGR.current = key ? { log: createSessionLogger({ api, key }), ids: new Map() } : null; // ids: history item id -> the cid its line was appended under
  }
  /** Append the chat lines a dispatch added to history. Restored lines (log, snapshot, /resume) never come through here. Never throws. */
  const logNewItems = (prev, next) => {
    const L = LOGR.current; if (!L) return;
    try {
      const fresh = next.length >= prev.length && (!prev.length || next[prev.length - 1] === prev[prev.length - 1]) ? next.slice(prev.length) : (() => { const seen = new Set(prev.map((x) => x.id)); return next.filter((x) => !seen.has(x.id)); })();
      for (const it of fresh) {
        if (it.restored || it.logCid || L.ids.has(it.id)) continue;
        const line = lineOfItem(it, { orgId: api.orgId?.() ?? null, slot: where.current?.slot ?? null });
        const cid = line ? L.log.add(line) : null;
        if (cid) L.ids.set(it.id, cid);
      }
    } catch { /* the log never breaks the window */ }
  };
  const R = React.useRef({ abort: null, histIdx: -1, history: [], stash: [], reviewing: false, fallbackTimer: null, ctrlCTimer: null, banner: null, closed: false, pollTimers: new Set(), caps: { steer: true, interrupt: true }, confirmMulti: null, roster: { rows: [], all: false, allRows: [], alerts: [], sources: null, on: true, focus: false, sel: 0, peek: false, confirm: null, stopping: false } });
  // QUOXON-HISTORY: Up recalls what was typed in earlier runs too (most recent first); main.js passes the file store.
  if (!R.current.histLoaded) { R.current.histLoaded = true; try { R.current.history = historyStore?.load?.() || []; } catch { R.current.history = []; } }
  // remember: a /verify-email line with a 6-digit run (a PIN typed by mistake) is stored as the verb only
  const remember = (t0) => { const t = /^\/verify-email(\s|$)/i.test(String(t0).trim()) && /(^|\D)\d{6}(\D|$)/.test(String(t0)) ? '/verify-email' : redactSecrets(t0); if (pushHistory(R.current.history, t)) { try { historyStore?.add?.(t); } catch { /* history is a convenience */ } } };
  // E5: when this profile was last seen (read once at launch, before it is refreshed), and a throttled touch.
  const AWAY = React.useRef({ last: null, touched: 0 });
  const touchSeen = (force = false) => {
    const now = Date.now();
    if (!away || (!force && now - AWAY.current.touched < 60000)) return;
    AWAY.current.touched = now;
    try { away.write(profile, now); } catch { /* best effort */ }
  };

  const SND = React.useRef(null); SND.current ??= createSound({ api, stdout }); // QuoxSound: one subscription point (dispatch)
  /** QUOXON-FW15: the one card shown: the oldest waiting approval (this conversation first, then other sessions/plugins) not dismissed with Tab. */
  const queueOf = (st) => { const all = orderApprovals([...st.approvals, ...st.waiting], LC.current.all().map((c) => c.id)); const live = new Set(all.map(x => x.callId)); for (const id of K.current.dismissed) if (!live.has(id)) K.current.dismissed.delete(id); if (AWAY.current.afk) return []; /* AFK-QUIET-CARDS: away = no card, no armed answer keys; the count rides the notify bar until /back */ return all.filter(x => !K.current.dismissed.has(x.callId)); };
  // quox#1492 ONE PROMPT AT A TIME: two y/N prompts are never live together. Whichever opened first holds the keyboard and is
  // the only one drawn; the later one waits its turn. A card that arrives while a question is open (an org switch, a run
  // request, a walk card) is held back until that question is answered, then shows freshly armed (syncGuard). A question
  // that opens while a card is up waits behind the card (render). askSince is when the current run of open questions began.
  const PQ = React.useRef({ askSince: null, askOpen: () => false });
  const syncAskSince = (now = Date.now()) => { const open = Boolean(PQ.current.askOpen()); if (open && PQ.current.askSince == null) PQ.current.askSince = now; else if (!open) PQ.current.askSince = null; };
  const heldBehindAsk = (c) => PQ.current.askSince != null && PQ.current.askSince <= (c.displayedAt ?? c.shownAt ?? 0);
  const headCard = (st) => { syncAskSince(); const c = queueOf(st)[0] || null; return c && heldBehindAsk(c) ? null : c; }; // synced on every call, card or not: the question's start is known before any card arrives
  const SCX = React.useRef(null); SCX.current ??= createScreenContext(); // SCREEN-CONTEXT: the events ring + changed-only bookkeeping for the terminal block
  const dispatch = (a) => {
    syncAskSince(); // quox#1492: before the reducer stamps a new card's time, so a question already open always counts as first
    // A slash command whose request failed for want of a user session: one signed-out line plus the single
    // sign-in offer (never the plain-CLI service-key paragraph). Covers every command's error path.
    if (a.type === 'error' && NO_SESSION_RE.test(String(a.text || ''))) { noSessionAnswer(); return; }
    if (a.type === 'note') SCX.current.notice(a.text, a.tone);
    else if (a.type === 'error') SCX.current.error(a.text);
    else if (a.type === 'event' && a.ev) {
      if (a.ev.type === 'error') SCX.current.error(a.ev.error || a.ev.message || 'error');
      else if (a.ev.type === 'turn.finished' && a.ev.status && !['ok', 'success', 'completed'].includes(a.ev.status)) SCX.current.failedTurn(a.ev.status);
    }
    transcript?.action(a.redact !== undefined ? { ...a, text: a.redact } : a); // dev transcript capture (off by default; see transcript.js); `redact` is what the capture sees instead of a secret-bearing text
    const prevS = S.current; S.current = reduce(prevS, { now: Date.now(), ...a }); if (S.current.history !== prevS.history && a.type !== 'history.add' && a.type !== 'resume' && !a.nolog) logNewItems(prevS.history, S.current.history); if (!AWAY.current.afk) SND.current.observe(prevS, S.current, a); // DND: no sound while away
    if (!AWAY.current.afk && motionOn && !mono() && feats().moods) { const m = DC.current.moodFor(prevS, a, S.current); if (m) playDragon(m); }
    if (!AWAY.current.afk && (S.current.waiting?.length || 0) > (prevS.waiting?.length || 0)) DC.current.waitingCards(prevS, S.current).then((shown) => { if (shown) bump(n => n + 1); }, () => {}); // another session's approval from a dragon agent: its dragon (the Q dragon only reacts to this conversation's cards, so never two) // cinematic: the dragon reacts (one moment engine: an attached companion owns the moment instead, dragonMoments.js)
    syncGuard();
    if (!R.current.closed) bump(n => n + 1);
  };
  // Per shown card: remember the key that was already down when it appeared, and restart the typed word. Run on every
  // dispatch, and again before a key reaches the card and at render (quox#1492): a card that comes out from behind an
  // answered question is armed from the moment it is in front, even when nothing was dispatched in between.
  function syncGuard() {
    const c0 = headCard(S.current);
    if (!c0 && K.current.guard) {
      K.current.cardGoneAt = Date.now();
      const ra = SC.current?.runAsk; // RUN-KEYSTROKE (VULCAN re-review 2, HIGH): a run card that sat beside the approval card is armed again now it is in front, catching the key still held
      if (ra) { const k = K.current; ra.at = Date.now(); ra.heldKey = k.lastKeyAt != null && Date.now() - k.lastKeyAt < HELD_WINDOW_MS ? k.lastKeyCh : null; }
    }
    const gid = c0 ? `${c0.callId}:${c0.displayedAt}` : null;
    if (gid !== K.current.guard?.id) {
      const k = K.current;
      const held = c0 && k.lastKeyAt != null && Date.now() - k.lastKeyAt < HELD_WINDOW_MS ? k.lastKeyCh : null;
      k.guard = gid ? { id: gid, heldKey: held, since: Date.now() } : null;
      k.confirm = false; k.cardFocus = false;
    }
  }
  const edit = (a) => { B.current = bufferReducer(B.current, a); R.current.composerAt = Date.now(); if (!B.current.text) { R.current.multiWarned = false; R.current.confirmMulti = null; } bump(n => n + 1); };
  // ASK-SETTLE (owner 2026-10-17: "questions should go once answered, or change to answer"): an ask is a LIVE card
  // (never printed to scrollback while open); reconcileAsks settles it to one line once it is no longer open.
  const askSeq = React.useRef(0);
  // answering: an optional "▶ ANSWERING: ..." header drawn ON the live ask card (QUOXON ONE-PROMPT), so it goes when the card settles
  const say = (text, tone, answering = null) => {
    R.current.spinStop?.(); // INSTANT-FEEDBACK: the first printed line replaces the spinner
    if (tone !== 'ask') return dispatch({ type: 'note', text, tone });
    const id = `ask-${++askSeq.current}`;
    R.current.lastAsk = { text, question: askQuestion(text), id, ...(answering ? { answering } : {}) };
    K.current.composerClicked = false; // TUI-INPUT: a new card is the active prompt until the composer is clicked again
    dispatch({ type: 'ask.open', id, text, at: Date.now(), ...(answering ? { answering } : {}) });
    if (typeof queueMicrotask === 'function') queueMicrotask(() => reconcileAsks()); // bind it to its open state
    return undefined;
  };
  // QUOXON-ASK: every question for the human is ONE shape (▶ reason. question? keys), highlighted. Never say a raw y/N.
  const ask = (question, opts) => say(askText(question, opts), 'ask', opts?.answering || null);
  // LAZY-AI-CLI (owner 2026-10-19): when something needs Claude Code or Codex and this server lacks it, offer to
  // install it THEN, as one y/N card (never "type this command"). The server installs the vendor's own npm package.
  const offerInstall = async (tool) => {
    const t = INSTALL_TOOLS[tool];
    const plan = api.providerCliPlan ? await api.providerCliPlan(tool) : null;
    if (!plan?.ok) {
      if (plan?.status === 403) say(`${t.name} isn't installed on this server. An instance admin can install it from the Quox terminal.`, 'warn');
      else if (plan?.status === 404 || plan?.status === 405 || !api.providerCliPlan) say(`${t.name} isn't installed on this server, and this server is too old to install it for you. Update the server first.`, 'warn');
      else say(`${t.name} isn't installed on this server, and Quox could not check npm right now (${plan?.error || 'no answer'}).`, 'warn');
      return nextInstallOffer();
    }
    say(planLine(plan), 'dim');
    R.current.installAsk = { tool, plan, at: Date.now() };
    return ask(offerQuestion(tool, plan), { action: `install ${t.name}`, reason: `${t.vendor}'s own package, downloaded from npm onto this server.` });
  };
  function nextInstallOffer() {
    const q = R.current.installQueue;
    if (!q || !q.length) return undefined;
    return offerInstall(q.shift());
  }
  async function installNow(a) {
    say(`◐ installing ${INSTALL_TOOLS[a.tool].name} ${a.plan?.version || ''} on the server (a minute or two)`.trim(), 'dim');
    const r = await runInstall(api, a.tool, { onProgress: (l) => say(l, 'dim') });
    for (const l of r.lines) say(l, r.ok ? 'ok' : 'warn');
    if (r.ok) bump(n => n + 1);
    return nextInstallOffer();
  }
  // PLAN MODE: this window's mode ('ask' | 'plan'). Window-scoped: rides /restart, never the shared profile.
  const MD = React.useRef(null); MD.current ??= normMode(mode);
  const askerName = () => String(SN.current?.agent || where.current?.agent || 'Quox').toUpperCase(); // a model-suggested command: who asks
  /** Z2H-3c: add-a-host lines, after probing that the server can actually serve its installer (null = unknown). */
  const hostLines = async () => {
    const base = await (api.hostsBaseUrl?.() ?? api.serverUrl?.());
    let check = null; try { check = base && api.hostInstallCheck ? await api.hostInstallCheck(base) : null; } catch { check = null; }
    return addHostLines(base, check);
  };
  // /model: the --provider flag wins for this run ('auto' = ignore the saved choice), else the profile's saved choice.
  const MC = React.useRef(modelChoice === 'auto' ? null : normChoice(modelChoice) || (api.modelChoice?.() ?? null));
  // /connect card: owns its own secret box; the key never enters dispatch, the buffer or history.
  const CN = React.useRef(null);
  CN.current ??= createConnectController({ api, note: (t, tone) => say(t, tone), emit: (a) => dispatch(a), refresh: () => bump(n => n + 1) });
  // /login card: email (prefilled), masked password, MFA code if asked. Same login path as `quox login`.
  // Signed out: offer the fix as y/N (y = the same flow as /login), not only instruct. Same 2-minute ask window as the other offers.
  const offerSignIn = () => { R.current.loginAsk = { at: Date.now() }; R.current.loginOfferedAt = Date.now(); say(askText('Sign in now?', { title: `Signed out of ${profile}.`, action: 'open the sign-in card (same as /login)' }), 'ask'); };
  // Once per sign-out: a ref (not state) so concurrent polls in one tick and the stale-credentials retry cannot re-announce.
  const soNoticed = React.useRef(Boolean(signedOutProp));
  const NO_SESSION_RE = /No authentication token|QUOX_SERVICE_KEY|service key|valid jwt|session expired|not signed in/i;
  const noSessionAnswer = () => {
    const first = !soNoticed.current;
    setSignedOut(signedOutRef.current || { reason: null }); soNoticed.current = true;
    say(SIGNED_OUT_LINE, 'error');
    const now = Date.now();
    const live = R.current.loginAsk && now - R.current.loginAsk.at < signInAskMs;
    // An expired, unanswered ask is offered again on the next failing command, at most once per signInReofferMs (transcript finding 2026-11-14).
    const due = now - (R.current.loginOfferedAt || 0) >= signInReofferMs;
    if (!live && (first || due)) offerSignIn();
  };
  const markSignedOut = (reason = null) => { if (BL.current) return; setSignedOut({ reason }); if (soNoticed.current) return; soNoticed.current = true; say(signedOutCard(profile, reason), 'error'); offerSignIn(); };
  React.useEffect(() => { if (signedOutProp) offerSignIn(); }, []); // a window that started signed out gets the same offer
  const LI = React.useRef(null);
  LI.current ??= createLoginController({ api, note: (t, tone) => say(t, tone), refresh: () => bump(n => n + 1), onSignedIn: () => {
    R.current.loginAsk = null; soNoticed.current = false; setSignedOut(null); BL.current = blockedProp || null;
    R.current.notify = { fails: 0, authLost: false };
    dispatch({ type: 'notify', patch: { error: null } });
    refreshNotify(); refreshRoster();
    if (away && api.away) { const last = AWAY.current.last; if (awayDue(last)) api.away(new Date(last).toISOString()).then((d) => dispatch({ type: 'object', obj: { type: 'away', data: { ...d, compact: true } } }), () => {}); }
  } });
  // QUOXON-STEPUP: the PIN card. The digits live in its closure box only: never dispatched, buffered, in history,
  // undo, the transcript or any log. Agent logins never get a PIN field (slash/stepUp.js).
  const SU = React.useRef(null);
  const AO = React.useRef(null); AO.current ??= { st: createAutoOpen({ enabled: autoOn(api.settings?.()) }), timer: null, noticeAt: 0, othersDone: false, otherCounts: new Map(), waitSaid: false, dead: false }; // APPROVALS-AUTO: new approvals open by themselves
  const OO = React.useRef(null); OO.current ??= createOrgOffer(); // QUOXON org-switch offer: which other-org items were already offered
  SU.current ??= createStepUp({ api, agentLogin: () => WHO.current.agentLogin, onAgentLogin: () => offerSwitch(), refresh: () => bump(n => n + 1), note: (t, tone) => say(t, tone), emit: (a) => dispatch(a), settingsUrl: async () => { try { const b = await api.dashboardBase?.(); return b ? `${String(b).replace(/\/$/, '')}/settings` : null; } catch { return null; } } });
  const SUC = React.useRef(null);
  SUC.current ??= createStepUpCmds({ api, stepUp: SU.current, say: (t, tone) => say(t, tone), confirm: createConfirm({ say: (t, tone) => say(t, tone) }), lastBlock: () => R.current.lastBlock || null, orgOf: () => api.orgId?.() || null });
  // L0 palette: opens under the composer while the draft is a bare /word (slash/paletteController.js).
  const PL = React.useRef(null);
  // QUOXON-FW6: model favourites + default (server-side user preferences; profile = cache).
  const MP = React.useRef(null);
  MP.current ??= { prefs: normPrefs(api.localModelPrefs?.()), touched: false, warned: false };
  const PK = React.useRef(null); // /resume, /config, /model
  PK.current ??= createPicker({ refresh: () => bump(n => n + 1) });
  const MM = React.useRef(null);
  MM.current ??= createModelCmd({
    api, say: (t, tone) => say(t, tone), command: (l) => command(l), mc: MC, mp: MP,
    picker: PK.current, state: S, bump: () => bump(n => n + 1), cols: () => cols
  });
  const KC = React.useRef(null); KC.current ??= createKillerCmds({ api, say: (t, tone) => say(t, tone), getState: () => S.current, getFields: () => streamFields(MC.current) }); // /watch, /automate, /crystallize
  // /undo last and /wish (slash/undoWish.js): one card, y/n on the next composer line.
  const HW = React.useRef(null); // CUSTOM-HATS: /hat new|edit|delete walk
  HW.current ??= createHatWalk({ api, say: (t, tone) => say(t, tone), bump: () => bump(n => n + 1) });
  // TUI-POLISH: /broadcast asks before resending text whose last send had an unknown outcome (slash/broadcastRun.js)
  const BCF = React.useRef(null); BCF.current ??= createConfirm({ say: (t, tone) => say(t, tone), cancelText: 'Not sent again.', expiredText: 'That ask expired, so nothing was sent. Run /broadcast again.' });
  const UW = React.useRef(null);
  UW.current ??= createUndoWish({
    api, say: (t, tone) => say(t, tone), getItems: () => [...S.current.history, ...S.current.blocks],
    runTurn: (t) => runTurn(t),
    draft: async (prompt) => { // the spec is drafted by a normal governed turn; its answer is read back
      if (S.current.turn) throw new Error('wait for the current turn or press Esc first');
      const before = (S.current.answers || []).slice(-1)[0]?.id ?? null;
      await runTurn(prompt);
      const last = (S.current.answers || []).slice(-1)[0];
      return last && last.id !== before ? last.text : null;
    }
  });
  const CH = React.useRef(null);
  CH.current ??= createChallengeCmd({ api, say: (t, tone) => say(t, tone), getState: () => S.current, sendTurn: (t) => submit(t) });
  const SPN = React.useRef(null);
  SPN.current ??= createSpawnCmd({ api, say: (t, tone) => say(t, tone), session: () => SN.current.name || S.current.ctx.conversationId || 'quox', from: () => senderLabel({ slot: where.current.slot || null, display: myDisplay() }), statePath: spawnStatePath });
  React.useEffect(() => { if (!blocked && !demoLabel && api.slotSay) SPN.current.sweep().catch(() => {}); }, []);
  // QUOXON restore (owner 2026-11-16): one line at start when the box booted recently and sessions that ran are off.
  // AS-18 (owner 2026-11-18): the first window after a boot (per boot id, remembered by rebootCheck) shows ONE offer line
  // and posts it to hitl once; y / pick / n answers it (onEnter). Never runs anything by itself; an agent window skips it.
  React.useEffect(() => {
    if (blocked || demoLabel) return;
    (async () => {
      let offer = null;
      if (typeof rebootCheck === 'function' && agentLoginProp !== true) { try { offer = await rebootCheck(api); } catch { offer = null; } }
      if (offer && offer.line) {
        say(offer.line, 'accent');
        R.current.rebootOffer = { at: Date.now() };
        if (api.slotSay && offer.post) Promise.resolve(api.slotSay('hitl', offer.post, { roomSession: roomMe(), fast: true })).catch(() => {});
        return;
      }
      if (typeof bootNudge === 'function') { const t = await bootNudge(); if (t) say(t, 'accent'); }
    })().catch(() => {});
  }, []); // release this session's overdue VMs
  // GRIPE-QUEUE: gripes saved while Quox did not answer are filed on start and then at most once per 2 minutes (the queue itself enforces the gap).
  const gripeSweep = React.useRef(null);
  gripeSweep.current = async (force = false) => {
    if (!api.gripeRetry) return;
    let r; try { r = await api.gripeRetry({ force }); } catch { return; }
    for (const it of r?.filed || []) say(gripeQueuedFiledLine(it.url));
    for (const it of r?.expired || []) say(`Gripe not filed after 24 h, giving up: "${whole(it.text)}" (re-file it with /gripe!)`, 'warn');
  };
  React.useEffect(() => {
    if (blocked || demoLabel || !api.gripeRetry) return undefined;
    gripeSweep.current();
    const t = setInterval(() => gripeSweep.current(), 125000);
    return () => clearInterval(t);
  }, []);
  // QUOXON-FW17: custom rows above the status line (rows.js engine, slash/rowCmd.js).
  const RW = React.useRef(null);
  RW.current ??= createRowCmd({
    api, say: (t, tone) => say(t, tone), bump: () => bump(n => n + 1), cols: () => cols,
    engine: createRowEngine({ fetchUrl: (u) => (api.rowFetch ? api.rowFetch(u) : Promise.reject(new Error('not available'))), fetchQuox: (src) => (api.rowFetchQuox ? api.rowFetchQuox(src) : Promise.reject(new Error('not available'))), runCmd: runShell, onChange: () => bump(n => n + 1) })
  });
  // Rows load once the window is usable: a window started signed out loads them after /login (owner lost the QPE bar 2026-10-15).
  const rowsLoaded = React.useRef(false);
  React.useEffect(() => { if (!blocked && !demoLabel && !rowsLoaded.current) { rowsLoaded.current = true; RW.current.load(); } }, [blocked]);
  React.useEffect(() => () => RW.current.stopEngine(), []);
  // AS-13 OCULUS lane (oculusLane.js): a second lane in this window with its OWN conversation; rows from the feed, no model.
  const OC = React.useRef(null);
  OC.current ??= createOculusLane({ api, session: () => slotSession(), onChange: () => bump(n => n + 1) });
  React.useEffect(() => () => OC.current.close(), []);
  // EXTENSIONS (extensions.js): optional npm packages listed in ~/.quox/extensions.json. They can open an approval or
  // preselect an answer; the user confirms here. Core ships no extension-specific code.
  const DK = React.useRef(null);
  DK.current ??= createExtensionHost({
    env,
    getSettings: () => api.settings?.() || {},
    handlers: {
      openApproval: (n, id) => {
        if (id != null) { const i = (R.current.deckItems || []).findIndex(x => String(x?.id) === id); if (i < 0) return false; n = i + 1; } // contract v1: the id decides, a gone id is refused
        command(`/approvals ${n}`);
        return true;
      },
      preselect: (n, option, id) => {
        if (id != null) { const i = (R.current.deckItems || []).findIndex(x => String(x?.id) === id); if (i < 0) return false; n = i + 1; }
        const it = (R.current.deckItems || [])[n - 1];
        const draft = deckPickDraft(it, n, option);
        if (!draft) return say(`Extension: no such option "${option}" for [${n}].`, 'warn');
        edit({ type: 'set', text: draft }); // preselected only: the answer goes when the user presses Enter
        say(`Preselected: ${draft.trim()}. Press Enter to confirm.`, 'accent');
      },
      note: (t, tone) => say(t, tone),
      changed: () => { setExtEntries(DK.current.commands()); bump(n => n + 1); }
    },
    log: () => {}
  });
  const extDispatch = async (cmd, restArg) => { // a loaded extension's own slash command; true when one handled it
    const xr = await DK.current.runCommand(cmd, restArg, { say: (t, tone) => say(t, tone), org: orgShown(), host: DK.current });
    if (!xr.handled) return false;
    if (xr.error) say(`${cmd}: ${xr.error}`, 'warn'); else if (typeof xr.result === 'string') say(xr.result); else if (xr.result?.text) say(xr.result.text, xr.result.tone);
    return true;
  };
  const extLoad = async (name, quiet) => { const r = await DK.current.load(name); if (!quiet || r.ok) say(r.text, r.ok ? 'ok' : 'warn'); return r; };
  React.useEffect(() => {
    if (!blocked && !demoLabel) for (const x of readExtList()) if (x.enabled) extLoad(x.name, true).catch(() => {});
    return () => { DK.current.unloadAll(); };
  }, []);
  React.useEffect(() => { // fleet for extensions: a light 30 s poll of the existing host list, only while an extension is loaded
    if (!DK.current.armed() || !api.mentionHosts) return undefined;
    let dead = false;
    const poll = () => api.mentionHosts().then((h) => { if (!dead) { R.current.fleetHosts = h; bump(n => n + 1); } }, () => { if (!dead) { R.current.fleetHosts = null; } });
    poll(); const id = setInterval(poll, 30000);
    return () => { dead = true; clearInterval(id); };
  }, [DK.current.armed()]);
  React.useEffect(() => { // push what this window already holds; the host dedupes and throttles to 1/s
    if (!DK.current.armed()) return;
    const rows = R.current.roster?.allRows || [];
    DK.current.push({
      org: { id: R.current.orgId ?? api.orgId?.() ?? null, name: orgShown() },
      items: R.current.deckItems || [],
      health: { collector: R.current.notify?.fails > 0 || S.current.notify?.error ? 'down' : 'ok', rows: rows.some(r => r.state === 'failed') ? 'warn' : 'ok' },
      loops: LC.current.all().map(c => ({ id: c.state.id, title: c.state.title, turn: c.state.iteration ?? c.state.turn, max: c.state.maxTurns, status: c.state.done ? (c.state.state === 'failed' ? 'failed' : 'done') : 'running' })),
      fleet: R.current.fleetHosts || null,
      evidence: api.evidenceChain?.() || null, // quoxon holds no chain status today: 'unknown' unless the api provides one
      readOkAt: (R.current.readOkAt ??= Date.now()), // last good approvals read: older than 60 s makes state.stale
      sessions: { active: rows.filter(r => r.state === 'running').length }
    });
  });
  PL.current ??= createPalette({
    getDraft: () => B.current.text, setDraft: (t) => edit({ type: 'set', text: t }),
    run: (t) => { remember(t); command(t); }, say: (t, tone) => say(t, tone),
    ctx: () => ({ api, caps: R.current.contract, blocked: BL.current, uses: R.current.slashUse ?? (R.current.slashUse = (api.settings?.() || {})[USE_SETTING] || {}) }),
    source: createArgSources({ api, getPrefs: () => MP.current.prefs, getRows: () => RW.current?.all(), getInbox: () => ({ list: () => R.current.inboxList || [], mutes: () => (api.settings?.() || R.current.sessionSettings || {}).inboxMutes }), getExt: () => ({ listed: () => readExtList().map(x => x.name), loaded: () => DK.current.loadedNames(), panels: () => DK.current.panels(), keys: (n) => DK.current.settingsInfo(n).defs || [] }) }),
    refresh: () => bump(n => n + 1),
    // MENTIONS: agents, hosts and tasks fetched once per session on the first @; receipts are this session's own tool envelopes
    mentions: blocked ? null : { cache: createMentionCache({ load: () => loadMentions(api), refresh: () => bump(n => n + 1) }), local: () => receiptMentions([...S.current.history, ...S.current.blocks]) }
  });
  React.useEffect(() => MM.current.startOnDefault({
    flagged: modelChoice != null, off: Boolean(blocked || demoLabel),
    dispatchCtx: () => dispatch({ type: 'ctx', ctx: NO_RAN })
  }), []);
  // TUI-STATUS: the registered server this runs on, read once at start (a restart re-reads); null = show nothing
  const SV = React.useRef(null); SV.current ??= { chip: null };
  React.useEffect(() => { // retry every 3 min (max 20) until the lookup succeeds: a collector restart at startup must not hide the chip for the whole session; failing shows nothing
    if (blocked || demoLabel || !api.serverChip) return undefined;
    let stopped = false, timer = null, tries = 0;
    const attempt = () => { tries++; Promise.resolve().then(() => api.serverChip()).then((c) => { if (stopped) return; if (c?.name) { SV.current.chip = c; dispatch({ type: 'notify', patch: {} }); } else if (tries < 20) timer = setTimeout(attempt, 180000); }).catch(() => { if (!stopped && tries < 20) timer = setTimeout(attempt, 180000); }); };
    attempt();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, []);
  const LG = React.useRef(null); LG.current ??= createLedger(); // /cost, /context: real usage only
  // /restart auto: saved per profile (profile.quoxon.restartAuto). `newId` = the newest installed build seen; `cancelledId` = the build whose countdown a key cancelled.
  const AR = React.useRef(null); AR.current ??= { on: (api.settings?.() || {}).restartAuto === true, newId: null, cancelledId: null, timer: null, endsAt: 0, busyAt: 0, lastRestartAt: Number((api.settings?.() || {}).lastRestartAt) || 0, quietId: null, mountedAt: Date.now() };
  // COALESCE (owner 2026-10-27): after a restart, no auto-restart for a cool-off (prop, else setting restartCooloffMin, else 30 min); a build landing
  // inside it shows one quiet line (Enter restarts); afterwards the countdown also waits for autoIdleMs (default 2 min) without a keypress.
  const cooloffMs = () => { if (restartCooloffMs != null) return restartCooloffMs; const m = (api.settings?.() || {}).restartCooloffMin; return (m != null && Number.isFinite(Number(m)) && Number(m) >= 0 ? Number(m) : 30) * 60000; };
  const idleNeededMs = () => autoIdleMs ?? 120000;
  // READING-HOLD (owner 2026-11-17: "restart loses slot chat.... i was still reading that"): an AUTO restart never starts or
  // fires while the scroll view (the alt-screen reader) is up, or within idleNeededMs of a live slot/room message arriving.
  // Manual /restart and Enter (on the countdown or the held line) are not held.
  const reading = () => Boolean(MO.current?.view) || Date.now() - (AR.current.slotAt || 0) < idleNeededMs();
  const inCooloff = () => AR.current.lastRestartAt > 0 && Date.now() - AR.current.lastRestartAt < cooloffMs();
  // Countdown length: the autoRestartMs prop (tests), else QUOX_RESTART_COUNTDOWN seconds (default 10; 0 = restart at once).
  const countdownMs = () => { if (autoRestartMs != null) return autoRestartMs; const n = Number(env.QUOX_RESTART_COUNTDOWN); return (env.QUOX_RESTART_COUNTDOWN != null && env.QUOX_RESTART_COUNTDOWN !== '' && Number.isFinite(n) && n >= 0 ? n : 10) * 1000; };
  const cdLog = (phase, seconds = null) => transcript?.action({ type: 'restart.countdown', phase, seconds, build: AR.current.newId }); // lifecycle in the dev transcript
  const stopCountdown = () => { clearTimeout(AR.current.timer); AR.current.timer = null; AR.current.endsAt = 0; AR.current.waiting = null; };
  // A land refreshes the CLI and redeploys the collector together: an AUTO restart waits for the server's /health (every
  // serverPollMs, up to serverWaitMs), then restarts anyway. Manual /restart and Enter never wait.
  const serverUp = serverProbe || (api.health ? () => api.health(3000) : null);
  const autoFire = () => {
    const a = AR.current;
    if (!serverUp) { cdLog('timed-out'); doRestart({}, { auto: true }); return; }
    const token = {}; a.waiting = token; // set first: cancels and the idle check see a restart in flight
    Promise.resolve().then(() => serverUp()).catch(() => null).then((first) => {
      if (AR.current.waiting !== token || R.current.closed) return;
      if (!autoIdle(true)) { stopCountdown(); cdLog('held'); bump(n => n + 1); return; } // a turn started while the health probe ran: never kill it
      if (first?.ok === true) { stopCountdown(); cdLog('timed-out'); doRestart({}, { auto: true }); return; } // healthy: no waiting line, as before
      beginWait(token);
    });
  };
  const beginWait = (token) => {
    const a = AR.current;
    a.endsAt = Date.now() || 1;
    a.timer = setTimeout(() => {}, serverWaitMs + 60000); // holds the countdown slot (keys, held-by-draft check); cleared by stopCountdown
    cdLog('waiting-for-server');
    bump(n => n + 1);
    waitForHealthy({ probe: serverUp, everyMs: serverPollMs, maxMs: serverWaitMs, cancelled: () => AR.current.waiting !== token || R.current.closed }).then((up) => {
      if (AR.current.waiting !== token || R.current.closed) return; // cancelled (Esc, Enter, a draft) or closed
      stopCountdown();
      if (AR.current.on && autoIdle(true)) { cdLog(up ? 'server-back' : 'wait-timed-out'); doRestart({}, { auto: true }); } else { cdLog('held'); bump(n => n + 1); }
    });
  };
  React.useEffect(() => (startSha ? buildWatch({ startSha, repeat: true, onNotice: (t, id) => {
    AR.current.newId = id || t;
    if (!AR.current.on) say(t === DIFFERENT_NOTICE ? t : 'a newer quox is installed: /restart (or /restart auto on)', 'dim');
  } }) : undefined), []);
  // A message the user sent that the server has not taken yet (no turn.started): R.current.unsent. An AUTO restart waits for
  // it (and for a running turn or a draft); only a send stuck past restartSendCapMs lets the restart go, and that text is
  // kept on disk and put back in the next window's composer (unsentSend.js). 2026-11-13: a restart cut a send silently.
  const sendCapped = () => { const u = R.current.unsent; return Boolean(u) && Date.now() - u.at >= restartSendCapMs; };
  const heldForMessage = () => !sendCapped() && Boolean(S.current.turn || B.current.text !== '' || R.current.unsent);
  const sayHeldForMessage = () => { const a = AR.current; if (a.msgHeldId === a.newId) return; a.msgHeldId = a.newId; cdLog('held-for-message'); say('↻ new version ready · restart waiting for your message to finish', 'dim'); };
  const autoIdle = (auto = false) => { // nothing for a restart to interrupt; `auto`: an auto restart, where a send stuck past the cap no longer holds it
    const s = S.current;
    const capped = auto && sendCapped();
    // AWAY-RESTART (2026-11-03): away/DND is the ideal time to restart (nothing to interrupt, DND restores from the server), so the dragon
    // sleep screen (/sleep opens it) and approvals queued for the morning (cards are closed while away) do not count as busy.
    const isAway = Boolean(AWAY.current.afk);
    return (!s.turn || capped) && (capped || !R.current.unsent) && (isAway || !s.approvals.length) && !s.pending.length && B.current.text === '' && !R.current.pendingWalk && !R.current.bang && (isAway || !R.current.sleep)
      && !R.current.restarting && !R.current.exiting && ![...(SC.current.bg?.values() || [])].some((e) => e.state === 'running')
      && !runAskOpen() && !wakeAskOpen() // CLI-QUOXON-13: an open run-request card or wake ask (or one waiting to open) is a prompt the restart would take
      && !LI.current.isOpen() && !SU.current.isOpen() && !CN.current.isOpen() && !PK.current.isOpen() && !blocked;
  };
  const wakeAskOpen = () => { const w = R.current.wakeAsk; return Boolean((w && Date.now() - (w.at ?? 0) < ASK_TTL) || SC.current.wakeWaiting); }; // the same 2-minute ask clock as openAskStates
  React.useEffect(() => {
    const id = setInterval(() => {
      const a = AR.current;
      if (!autoIdle(true) && B.current.text === '') a.busyAt = Date.now(); // a turn, approval or modal is open: the restart resumes autoResumeMs after it clears (composer text just holds while present)
      if (!a.on || !a.newId || a.newId === a.cancelledId || R.current.restarting) return;
      if (!inCooloff() && heldForMessage()) sayHeldForMessage(); // once per build: why the restart is not counting down
      if (!inCooloff() && !heldForMessage() && [...(SC.current.bg?.values() || [])].some((e) => e.state === 'running')) runsLeaveArmed('restart', { auto: true }); // RUN-KEYSTROKE: once per build, why it waits
      if (!a.timer && !a.waiting && inCooloff()) { if (a.quietId !== a.newId) { a.quietId = a.newId; say('↻ new version ready · Enter on an empty composer to restart', 'dim'); } return; } // coalesced: one quiet line, no countdown
      if (!a.timer && !a.waiting && a.lastRestartAt > 0 && Date.now() - (K.current.lastKeyAt ?? a.mountedAt) < idleNeededMs()) return; // cool-off over: wait for a quiet window
      if (!a.timer && !a.waiting && reading()) { if (a.readHeldId !== a.newId) { a.readHeldId = a.newId; cdLog('held-reading'); say(READ_HELD_LINE, 'dim'); } return; } // READING-HOLD: one line per build
      if (a.waiting && !a.timer) { if (!autoIdle(true)) { stopCountdown(); cdLog('held'); bump(n => n + 1); } return; } // health probe in flight: a turn that started meanwhile cancels the restart
      if (a.timer) { if (!autoIdle(true) || reading()) { stopCountdown(); cdLog('held'); bump(n => n + 1); if (R.current.pendingWalk) say('Restart held: it waits until the walkthrough ends.', 'dim'); } else bump(n => n + 1); return; } // ticks the visible countdown
      if (!autoIdle(true) || Date.now() - a.busyAt < autoResumeMs) return;
      const ms = countdownMs();
      if (ms <= 0) { cdLog('timed-out', 0); autoFire(); return; }
      a.endsAt = Date.now() + ms;
      cdLog('started', Math.round(ms / 1000));
      a.timer = setTimeout(() => { if (AR.current.on && autoIdle(true) && !reading()) { clearTimeout(a.timer); a.timer = null; a.endsAt = 0; autoFire(); } else { stopCountdown(); cdLog('held'); bump(n => n + 1); } }, ms);
      bump(n => n + 1);
    }, autoTickMs);
    return () => { clearInterval(id); stopCountdown(); };
  }, []);
  // /restart carried a slot: re-check it out under this window's label before the old one is gone. /restart auto tends to
  // fire just as a new build lands, which is often while the collector redeploys, so a timeout or 5xx is retried; if it
  // never answers, the "Reattach to slot X? y/N" ask is offered instead of leaving the window silently slotless.
  // QUOXON 2026-11-13: a restart with no slot to carry still names what is waiting (approvals) once the server answers
  React.useEffect(() => { if (restartAttach && !restartSlot && !blocked) waitForHealthy({ probe: serverUp, everyMs: serverPollMs, maxMs: serverWaitMs, cancelled: () => R.current.closed }).then(() => { if (!R.current.closed) stillWaiting({}); }); }, []);
  React.useEffect(() => { if (restartSlot && !blocked && api.checkoutSlot) waitForHealthy({ probe: serverUp, everyMs: serverPollMs, maxMs: serverWaitMs, cancelled: () => R.current.closed }).then(() => { if (!R.current.closed) carrySlot(restartSlot); }); }, []);
  // /restart carried an /attach (agent or slot): re-attach once the window can act (owner 2026-10-15 "why dont u reattach").
  const attachCarried = React.useRef(false);
  React.useEffect(() => {
    if (!restartAttach || restartAttach === RESTART_ATTACH_NONE || blocked || attachCarried.current) return; // detached at the restart: stay detached
    attachCarried.current = true;
    if (S.current.turn) { R.current.pendingAttach = restartAttach; say(`Re-attaching to ${restartAttach.replace(/^(agent|slot):/, '')} when this turn ends.`, 'dim'); return; } // a resumed turn would refuse it
    waitForHealthy({ probe: serverUp, everyMs: serverPollMs, maxMs: serverWaitMs, cancelled: () => R.current.closed }).then(() => { // the server may still be redeploying: attach only once it answers
      if (R.current.closed) return;
      if (S.current.turn) { R.current.pendingAttach = restartAttach; return; }
      R.current.noGreeting = true; R.current.attachFromRestart = true; command(`/attach ${restartAttach}`);
    });
  }, [blocked]);
  React.useEffect(() => { // any other way the resumed turn ends (reattach path, Esc): carry the attach then
    if (R.current.pendingAttach && !S.current.turn) { const a = R.current.pendingAttach; R.current.pendingAttach = null; R.current.attachFromRestart = true; command(`/attach ${a}`); }
  });
  /**
   * Move THIS window to org `t` ({ id, name }) now: new conversation, status bar, agent re-attach as on /restart.
   * `quick` (picker / `/org <name>`): the pick is the authorization, so one short line, and `makeDefault` also
   * changes the profile-wide default (the same change as `quox org switch` in a shell).
   */
  async function switchOrgNow(t, { quick = false, makeDefault = false } = {}) {
    const R0 = R.current, curId = R0.orgId ?? api.orgId?.() ?? null;
    if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
    if (!api.switchOrg) return say('Org switching is not available in this mode.', 'warn');
    if (t.id === curId && !makeDefault) return say(`Already in ${t.name}.`);
    let done;
    try { done = await api.switchOrg(t.id); } catch (e) { return say(`Not switched. ${e?.message || 'The server refused.'} You are still in ${R0.orgName ?? org ?? 'the same org'}.`, 'warn'); }
    const att = SN.current.agent ? `agent:${SN.current.agent}` : null;
    if (t.id !== curId) R0.prevOrg = curId ? { id: curId, name: R0.orgName ?? org ?? curId } : null; // /org back returns here
    // OWNER 2026-11-13 ("lost my chat"): each org keeps its own current conversation in this window. Remember the one we
    // leave; switching back reopens it from the server (its turns are the visible history), so a /restart resumes it too.
    const convos = R0.orgConvo ||= {};
    if (curId && S.current.ctx.conversationId) convos[curId] = S.current.ctx.conversationId;
    const back = convos[done.id] || null;
    R0.orgId = done.id; R0.orgName = done.name;
    R0.inboxEpoch = (R0.inboxEpoch || 0) + 1; R0.inboxSeen = null; R0.inboxList = []; R0.inboxAt = 0; // re-baseline: the new org's existing unread are not arrivals
    // AS-24 (owner transcript HIGH fp b9535716242e): the waiting model is scoped to ONE org. Everything it held was the old
    // org's (approvals, run requests, the owner queue, other-org counts, the away digest's open/unseen counts): it reads as
    // unknown ("approvals ?") until this org's own reads land, which start now rather than at the next poll.
    R0.openItems = null; R0.othersLast = []; SC.current.serverRuns = null; SC.current.ownerPending = null;
    dispatch({ type: 'notify', patch: { inboxBar: '', approvals: null, error: null, others: [], outstanding: undefined, blind: undefined, scopeAt: undefined } });
    syncApprovalRows();
    refreshNotify(); SC.current.serverRunsTick?.();
    dispatch({ type: 'ctx', ctx: { conversationId: null } });
    SN.current.name = null; SN.current.saved = null;
    if (done.id !== curId) dispatch({ type: 'queue.org', from: curId, to: done.id, fromName: R0.prevOrg?.name ?? curId });
    dispatch({ type: 'history.reset', keepSlot: true });
    if (stdout?.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H');
    setEpoch(e => e + 1); bump(n => n + 1);
    let scope = 'this window only; the profile default is unchanged';
    let tone = 'ok';
    if (makeDefault) {
      try { await api.makeOrgDefault(done.id); scope = 'this window and the profile default'; }
      catch (e) { scope = `this window only; could not change the profile default (${e?.message || 'refused'})`; tone = 'warn'; }
    }
    if (att) { R.current.noGreeting = true; command(`/attach ${att}`); }
    if (back) {
      say(quick ? `now in ${done.name} (${scope})` : `Back in ${done.name}. Reopening your conversation there.`, tone);
      await resumeTo({ id: back, title: loadNames(namesPath)[back]?.name || '', agent: null });
    } else {
      say(quick ? `now in ${done.name} (${scope})` : `Switched to ${done.name}. New conversation in that org.`, tone);
      await latestHere(done.name);
    }
    // QUOXON 2026-11-13: the cleared screen gets the held slot's feed back (server truth), and what still waits is named
    const sl = where.current.slot;
    const fr = sl ? await restoreFeed(sl) : {};
    return stillWaiting(fr);
  }
  /** A new conversation in an org this window has not used: name the server's latest one there, so nothing is lost silently. */
  async function latestHere(orgName) {
    if (!api.conversations) return undefined;
    let row;
    try { row = (await api.conversations(1))?.[0]; } catch { return undefined; } // a hint only; /resume lists them
    if (!row?.id || R.current.closed || S.current.ctx.conversationId) return undefined;
    const title = cleanTitle(row.title) && row.title !== '(untitled)' ? `"${whole(cleanTitle(row.title))}"` : 'an earlier one';
    return say(`Your latest conversation in ${orgName} is ${title}: ${mark(`/resume ${String(row.id).slice(0, 12)}`)} reopens it.`, 'dim');
  }
  async function carrySlot(nm) {
    for (let i = 0; ; i++) {
      if (R.current.closed || SC.current.slot) return; // closed, or this window checked a slot out meanwhile (/slot); a slot merely inherited from a parent Claude session does not count
      const r = await takeSlot(nm, true, { quietTransient: true, restore: true });
      if (!r?.transient) return;
      if (i >= slotRetryDelays.length) {
        if (R.current.closed || SC.current.slot) return;
        SC.current.reattach = { slot: nm, take: true, at: Date.now() };
        say(`slot ${nm}: could not reattach after the restart (${r.message}).`, 'warn');
        ask(`Reattach to slot ${nm}?`, { action: `/slot ${nm} --take` });
        return;
      }
      if (i === 0) say(reattachSlowLine({ slot: nm, message: r.message, restartSeenAt: R.current.restartSeenAt, lastGoodAt: R.current.lastGoodAt }), 'dim');
      await new Promise((res) => { const t = setTimeout(res, slotRetryDelays[i]); t.unref?.(); });
    }
  }
  React.useEffect(() => { // a TUI-held slot lapses to stale after 15m without a heartbeat
    if (!api.slotHeartbeat) return undefined;
    const id = setInterval(() => { const sl = where.current.slot; if (sl) api.slotHeartbeat(sl, slotSession()); }, 5 * 60 * 1000);
    id.unref?.();
    return () => clearInterval(id);
  }, []);
  // ---- QUOXON-MESH: slot chat (slotChat.js) ----------------------------------------------------------------
  // Dragon companion (Lucid, Hyperion, Seer, Sentinel, Drago, Cipher, Vulcan, Quoxperticus, Janus, Archivist, Architect, Roady, Weaver): attach state + real stream events; art and reducer live in dragonlab.
  const DC = React.useRef(null); DC.current ??= createCompanionController({ settings: () => api.settings?.() || {}, isTTY: Boolean(stdout?.isTTY), typing: () => B.current.text !== '', jobs: createDragonJobs({ reads: api.dragonReads || {}, context: () => ({ envelopeId: receiptMentions([...S.current.history, ...S.current.blocks])[0]?.value || null }) }) }); // each dragon's one job: a real read (dragon/jobs.js)
  // DRAGONS (owner 2026-12-18): a character with baked clips gets the animated delegation stage instead (delegationStage.js).
  // The plan fits the stage to the terminal NOW, after the measured chrome; a terminal it does not fit keeps the still dragon.
  const stagePlanFor = (ch) => { const cl = ch && stageClips(ch); return stagePlan({ tty: Boolean(stdout?.isTTY), on: !env.CI && delegationDragonOn(api.settings?.() || {}, env), reduced: !motionOn || motionPolicy(env).still, native: cl?.native, reserve: stageReserve(chromeH.current), cols, rows: termRows(stdout) }); };
  const dispatchEv = (a) => { DC.current.tap(a); const m = markDelegationStage(markDelegationDragon(a, a?.ev?.tool === 'delegate_to_agent' && delegationDragonOn(api.settings?.() || {}, env), termRows(stdout)), stagePlanFor); try { R.current.stage = stageTap(R.current.stage ?? STAGE_IDLE, m, Date.now()); } catch { R.current.stage = STAGE_IDLE; } dispatch(m); }; // dragons on: CommanderQ's hand-off gets a static dragon, sized to the terminal (delegationDragonSize), or the animated stage
  // QLOOP-LIVE: live loop cards in the chat stream (loopCards.js). A card is held live (commitLimit) until its loop finishes.
  const LC = React.useRef(null); LC.current ??= createLoopCards({ api, say: (t, tone) => say(t, tone), addItem: (it) => dispatch({ type: 'loopcard', card: it.card }), bump: () => { if (!R.current.closed) bump(n => n + 1); }, dragon: { summon: (d, cap) => DC.current.summon(d, cap) } });
  const SC = React.useRef(null); SC.current ??= { listener: null, slot: null, pendingFile: null, reattach: null, rooms: new Map(), active: null };
  const realCwd = () => (cwd ? String(cwd).replace(/^~(?=\/|$)/, osHome()) : process.cwd());
  const myDisplay = () => { try { return api.displayName?.() || null; } catch { return null; } };
  const myLabel = () => senderLabel({ slot: where.current.slot || null, display: myDisplay() });
  /** Listen on the held slot's live stream; every message lands as a chat line above the composer. */
  function listenSlot(nm, { since = null } = {}) {
    SC.current.listener?.stop(); SC.current.listener = null; SC.current.slot = nm || null;
    if (!nm || !api.slotStream || R.current.closed) return;
    const label = myLabel();
    let paused = false;
    const l = createSlotListener({
      open: (q, signal) => api.slotStream(nm, { since: q.since, excludeFrom: label }, signal),
      wait: api.slotWait ? ({ since }) => api.slotWait(nm, { since, excludeFrom: label }) : null,
      onMessage: (m0) => {
        // REPLY-ADDRESS: any message (say, broadcast, relayed) without a stamped from_slot gets its sender's held slot looked up
        if (m0.from_slot || !api.slots) return handle(m0);
        Promise.resolve().then(() => api.slots()).then(rows => handle(withSenderSlot(rows, m0)), () => handle(m0));
      },
      onState: (st) => {
        if (st.error && st.failures === 1 && !R.current.closed) { paused = true; streamPausedNote(`slot ${nm}`, st.error); }
        else if (st.connected && paused && !R.current.closed) { paused = false; say(`✔ slot ${nm}: reconnected`, 'dim'); }
      },
    });
    function handle(m) {
      {
        if (typeof m.text === 'string') m = { ...m, text: decodeEntities(m.text) };
        if (m.run && typeof m.text === 'string') m = { ...m, text: cleanRunWhy(m.text) }; // VULCAN: a run request's why is drawn as inert text, after entities are decoded
        noteReply(m); noteSender(m);
        if (R.current.closed || SC.current.slot !== nm || (label && m.from === label)) return;
        if (isOwnBroadcast(m, { label, display: myDisplay(), userId: api.userId?.() || null })) return; // your own broadcast is not news: the "BROADCAST sent" card told you
        if (AWAY.current.afk) { const rq0 = mkRun(m); if (rq0?.runnable) (SC.current.heldRuns ??= []).push({ rq: rq0, ln: slotLine(m) }); } // QUOXON RUN-REQUEST: DND queues it quietly; it comes up when you are back (expired ones say so, never run late)
        if (holdSlotMsg(m)) { rememberSender(m); return; } // DND: collected, no line, no bell, no run card
        { const ln = slotLine(m); const bc = parseBroadcastText(m.text); const rq = mkRun(m); if (rq) armRun(rq, ln, m); else dispatch({ type: 'slotmsg', line: bc ? { ...ln, urgent: bc.urgent, broadcast: true } : ln });
          DC.current.slotMessage(m, { broadcast: Boolean(bc), run: Boolean(rq) }).then((shown) => { if (shown) bump(n => n + 1); }, () => {});   if (!rq && !bc) offerStuckAttach(m); } // a session with a dragon speaks to you: its dragon appears (dragonMoments.js sender moments; mode on, not while typing, cooled per sender)
        AR.current.slotAt = Date.now(); // owner 2026-11-17 ("i was still reading that"): an auto restart waits while a fresh slot message is read
        rememberSender(m);
        feedSeen(nm, m); // QUOXON 2026-11-13: shown here, so a restart or org return calls it earlier, not unread
        if ((api.settings?.() || {}).slotBell !== 'off' && !AWAY.current.afk) { try { stdout?.write?.('\x07'); } catch { /* no tty */ } }
      }
    }
    SC.current.listener = l; l.start(since ? { since } : {});
  }
  // CLI-QUOXON-13 (quox#2116, owner 2026-12-05): a "stuck on a permission prompt" alert (stuck-session-alert.sh) ASKS
  // "Go into X now?" through the same attach ask as /sessions attach, instead of telling the owner to type it. Only for a
  // person login, never over an open ask/card/walk/picker or a draft, once per name per 10 minutes (the alert repeats
  // every minute or so); n just dismisses and nothing is ever approved.
  const STUCK_REASK_MS = 10 * 60 * 1000;
  function offerStuckAttach(m) {
    const t = String(m?.text || '');
    if (!/is stuck on a permission prompt/.test(t)) return;
    const hit = t.match(/\/sessions attach ([A-Za-z0-9_-]+)/);
    const name = hit && hit[1];
    if (!name || !SAFE_NAME.test(name) || isWebPty(env)) return;
    if (sessionActRefusal({ agentLogin: WHO.current.agentLogin, verb: 'attach', name })) return; // a person decides, failing closed
    if (R.current.sessionsAsk || R.current.pendingWalk || B.current.text || autoBusy()) return; // never steals the keyboard: today's text only
    const asked = (R.current.stuckAsked ||= new Map());
    if (Date.now() - (asked.get(name) || 0) < STUCK_REASK_MS) return;
    asked.set(name, Date.now());
    R.current.sessionsAsk = { verb: 'attach', name, session: name, via: 'session', at: Date.now() };
    say(askText(`${name} is waiting on a permission prompt. Go into ${name} now?`, { keys: 'y go in · n stay', action: `go into ${name}` }), 'ask');
  }
  // CLI-QUOXON-13 (owner 2026-12-05: "this could be better", "elegance please"): the stall walk. One stall at a time,
  // worst first, each with the attach ask (y go in · n next · q stop); quiet and idle ones after "walk those too?".
  // A person login only, never over an open ask; nothing is ever sent to a session or approved.
  function stallWalkOk() {
    return !isWebPty(env) && !sessionActRefusal({ agentLogin: WHO.current.agentLogin, verb: 'attach', name: 'x' });
  }
  function stallWalkStart(stalled, from) {
    const { first, rest } = splitStalls(stalled, { from });
    return stallWalkStep({ list: first, i: 0, rest });
  }
  function stallWalkStep(w) {
    if (w.i >= w.list.length) {
      if (!w.rest.length) return say('That was the last stalled session.', 'dim');
      R.current.sessionsAsk = { verb: 'stallwalk', stage: 'more', stalled: w.rest, at: Date.now() };
      return say(askText(restQuestion(w.rest), { keys: 'y walk · n stop', action: 'walk the rest one at a time' }), 'ask');
    }
    const s = w.list[w.i];
    if (!SAFE_NAME.test(s.name)) return stallWalkStep({ ...w, i: w.i + 1 });
    say(stallBlock(s), 'plain');
    R.current.sessionsAsk = { verb: 'attach', name: s.name, session: s.name, via: 'session', at: Date.now(), stallWalk: { ...w, i: w.i + 1 } };
    return say(askText(`Go into ${s.name} now?`, { keys: 'y go in · n next · q stop', action: `go into ${s.name}` }), 'ask');
  }
  /** /walkthrough's close: the sessions stalled on a permission prompt, offered as one more walk. */
  async function offerPermissionStalls() {
    if (R.current.closed || !stallWalkOk()) return;
    const over = localSessions || {};
    let pre;
    try { pre = gatherStalls({ quietMin: STALL_QUIET_DEFAULT }, { ...over, native: () => [] }); } catch { return; }
    if (!pre || pre.error || !pre.checked) return; // no quox session here: claude agents is never run
    let native = [];
    try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
    let res;
    try { res = gatherStalls({ quietMin: STALL_QUIET_DEFAULT }, { ...over, native: () => native }); } catch { return; }
    const n = (res?.stalled || []).filter(s => s.reason === 'permission').length;
    if (!n || R.current.closed || R.current.sessionsAsk || R.current.pendingWalk || B.current.text || autoBusy()) return; // never over an open ask
    const aged = promptAges(res.stalled, { native, nowS: (over.now ? over.now() : new Date()).getTime() / 1000, ...(over.stuckAlert ? { stuckAlert: over.stuckAlert } : {}) }); // the walk blocks age a prompt from when it appeared
    R.current.sessionsAsk = { verb: 'stallwalk', stage: 'walkthrough', stalled: aged, at: Date.now() };
    say(askText(permissionOffer(n), { keys: 'y walk · n no', action: 'walk the sessions waiting on a permission prompt' }), 'ask');
  }
  // ---- QUOXON 2026-11-13 feed restore (owner: "restart kills my chat feed... What if i haven't responded or read something yet") ----
  // The feed is server truth (slot read, run-request records, approvals); only the read cursor is kept locally (feedRestore.js).
  const feedKey = (slot) => ({ profile, orgId: R.current.orgId ?? api.orgId?.() ?? null, slot, path: feedCursorPath });
  function feedSeen(slot, m) { if (slot && m?.created_at) saveFeedCursor({ ...feedKey(slot), cursor: slotCursorOf(m) }); }
  /** Show the slot's recent messages again (marked earlier), anything unread as unread, pending run requests as live cards. */
  async function restoreFeed(nm) {
    const none = { since: null, unread: 0, runs: 0 };
    if (!nm || !api.slotMessages) return none;
    let rows;
    try { rows = await api.slotMessages(nm, FEED_REPLAY_N); } catch (e) { if (!R.current.closed) say(`slot ${nm}: could not reload its earlier messages (${e?.message || 'failed'}). /slot log ${nm} reads them.`, 'dim'); return none; }
    if (R.current.closed || !Array.isArray(rows) || !rows.length) return none;
    const label = myLabel();
    const prep = (m0) => { let m = typeof m0.text === 'string' ? { ...m0, text: decodeEntities(m0.text) } : m0; if (m.run && typeof m.text === 'string') m = { ...m, text: cleanRunWhy(m.text) }; return m; };
    const { earlier, unread, newest } = splitFeed(rows.map(prep), loadFeedCursor(feedKey(nm)), { mine: (m) => Boolean(label) && m.from === label });
    if (earlier.length) {
      say(`Earlier in slot ${nm} (the last ${earlier.length}, from the server):`, 'dim');
      for (const m of earlier) { const ln = slotLine(m); dispatch({ type: 'slotmsg', nolog: true, line: { ...ln, time: `${ln.time ? `${ln.time} · ` : ''}earlier` } }); } // nolog: a re-show, already logged when it first came in
    }
    let msgs = 0, runs = 0;
    if (unread.length) {
      say(`Unread in slot ${nm} since this window last saw it (${unread.length}):`, 'warn');
      let recs = null;
      if (unread.some((m) => m.run) && api.runRequests) { try { recs = new Map((await api.runRequests({ slot: nm })).map((x) => [x.id, x])); } catch { recs = null; } }
      for (const m of unread) {
        const ln = slotLine(m);
        if (!m.run) { dispatch({ type: 'slotmsg', line: ln }); msgs++; continue; }
        const rec = recs?.get(m.id) || null;
        const rq = rec?.status === 'pending' ? mkRun(m) : null;
        if (rq) { const exp = Date.parse(rec.expires_at); armRun(Number.isFinite(exp) ? { ...rq, expiresAt: Math.min(rq.expiresAt, runNow() + Math.max(0, exp - Date.now())) } : rq, ln); runs++; continue; }
        dispatch({ type: 'slotmsg', line: ln });
        const who = String(m.from || m.author_identity || 'someone').replace(/\s*\(.*$/, '').trim() || 'someone';
        const what = `${who}'s run request (${whole(String(m.run))})`;
        say(rec ? `${what} was ${rec.status}: not run, and nothing is waiting on it.` : `${what}: the server could not confirm it is still waiting, so it is not offered. Ask ${who} to send it again.`, rec ? 'dim' : 'warn');
      }
    }
    if (newest) saveFeedCursor({ ...feedKey(nm), cursor: newest });
    return { since: newest, unread: msgs, runs };
  }
  /** After a restore: name everything still waiting for this person (server counts), never drop it silently. */
  async function stillWaiting(f = {}) {
    let n = 0;
    try { n = api.approvals ? (approvalsForMe((await api.approvals()) || [], { userId: api.userId?.() || null, selfIds: selfIds() }) || []).length : 0; } catch { n = 0; } // AS-24: the same selector as the bar
    if (R.current.closed) return;
    // QUOXON (transcript review 2026-11-14, HIGH): the run requests come from the live tally, never a count frozen at
    // restore, and the line is re-said while its run card is still live, so an expired one drops out of it
    const line = { key: `still-waiting-${++askSeq.current}`, n, unread: f.unread || 0, runs: Boolean(f.runs) };
    const text = stillWaitingText(line);
    if (!text) return;
    if (line.runs) R.current.stillLine = line;
    dispatch({ type: 'note', text, tone: 'warn', key: line.key });
  }
  function stillWaitingText(l) {
    const pl = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
    const w = waitingTally().runs || {};
    const runs = l.runs ? (Number(w.open) || 0) + (Number(w.queued) || 0) : 0;
    const parts = [];
    if (l.n) parts.push(`${pl(l.n, 'approval')} (${mark('/approvals')})`);
    if (runs) parts.push(`${pl(runs, 'run request')} (the card above)`);
    if (l.unread) parts.push(`${pl(l.unread, 'unread slot message')} (above)`);
    return parts.length ? `Still waiting for you: ${parts.join(', ')}.` : '';
  }
  /** The restart line again from the tally, once a run request it counted settles (its card is still live then). */
  function refreshStillWaiting() {
    const l = R.current.stillLine; if (!l) return;
    const text = stillWaitingText(l) || 'Nothing is waiting for you now.';
    dispatch({ type: 'note.retext', key: l.key, text, tone: text.startsWith('Still') ? 'warn' : 'ok' });
    const w = waitingTally().runs || {};
    if (!((Number(w.open) || 0) + (Number(w.queued) || 0))) R.current.stillLine = null; // nothing left for it to drop
  }
  // QUOXON scroll view: while it is up, anything arriving updates its footer at once, and a new approval or run
  // request rings the bell once (owner: never miss an approval while scrolled back). Runs after every render.
  React.useEffect(() => { if (R.current.saver) saverTick(); }); // DRAGONS /screensaver: an approval, ask or run request that just arrived ends it (the card then shows)
  React.useEffect(() => {
    const v = MO.current.view;
    if (!v) return;
    const now = viewAlerts();
    const items = S.current.history.length;
    if (rings(v.alerts, now)) { try { stdout.direct(BELL); } catch { /* closed */ } }
    if (now.approvals !== v.alerts.approvals || now.runId !== v.alerts.runId || items !== v.items) { v.alerts = now; v.items = items; viewPaint(); }
  });
  React.useEffect(() => () => { SC.current.listener?.stop(); SC.current.listener = null; for (const t of SC.current.waits?.values() || []) clearTimeout(t); }, []);
  // ---- SLOT-RUN B: a slot sender asks the human to run ONE command here (slotRun.js) ------------------
  /** QUOXON RUN-REQUEST: a slot message -> its run request; recorded when this window can record decisions on the server. */
  function mkRun(m) {
    const rq = runRequest(m, { orgId: R.current.orgId ?? api.orgId?.() ?? null, now: runNow(), recorded: Boolean(api.slotRunDecide), readScript: readScriptHere });
    // QUOXIDENTITY AS-10(e): an agent login holding the slot is no person holder, so an org owner decides any run request
    // sent to it; this window can only say so (and how), never decide it
    if (rq && WHO.current.agentLogin && m?.slot_name && m.slot_name === where.current.slot) return { ...rq, ownerRouted: true, ownerOk: false, editable: false };
    return rq;
  }
  // ---- QUOXIDENTITY AS-10(e): run requests sent to a slot no person holds are decided by an org OWNER ----------------
  // The owner window learns of them by reading GET /api/v1/run-requests/pending (the same call as `quox run-request
  // pending`) at mount and then on the presence interval: it needs no slot. Each new one arms a card marked "owner decides".
  function ownerRowMessage(row) {
    return { id: row.id, org_id: row.org_id || (R.current.orgId ?? api.orgId?.() ?? null), slot_name: row.slot_name || null, from: row.requester_label || row.requester_identity, author_identity: row.requester_identity || null, ...(row.requester_from_slot ? { from_slot: row.requester_from_slot } : {}), text: cleanRunWhy(row.why || ''), run: row.cmd, created_at: row.created_at || null, ...(row.expires_at ? { expires_at: row.expires_at } : {}) };
  }
  function takeOwnerPending(d) {
    if (R.current.closed || !d) return;
    if (!d.ok) { if (d.status === 403) SC.current.ownerRole = 'not_owner'; return; } // the server's word: this login cannot decide them
    SC.current.ownerRole = 'owner';
    const orgAt = waitOrgId(); // AS-24 one org scope: the owner queue counts only for the org this window is in
    SC.current.ownerPending = { orgId: orgAt, ids: (d.rows || []).filter((x) => x?.id && !(Date.parse(x.expires_at) <= Date.now()) && (!x.org_id || x.org_id === orgAt)).map((x) => x.id) }; // AS-24: counted on the bar until decided
    const seen = (SC.current.ownerSeen ??= new Set());
    for (const row of d.rows || []) {
      if (!row?.id || seen.has(row.id) || row.cmd == null) continue;
      seen.add(row.id);
      const m = ownerRowMessage(row);
      const base = runRequest(m, { orgId: R.current.orgId ?? api.orgId?.() ?? null, now: runNow(), recorded: false, readScript: readScriptHere });
      if (!base) continue;
      const shownHash = commandHashOf(base.cmd); // VULCAN: the hash of the command the owner is SHOWN, never the row's word for it
      if (shownHash !== row.command_hash) { say(`Not offered: ${base.who}'s run request ${row.id} does not match its own hash, so it is not shown to decide and nothing ran.`, 'warn'); continue; }
      const left = Date.parse(row.expires_at) - Date.now();
      const rq = { ...base, ownerRouted: true, ownerOk: true, editable: false, commandHash: shownHash, expiresAt: runNow() + (Number.isFinite(left) ? Math.max(0, left) : RUN_TTL_MS) };
      const ln = slotLine(m);
      if (AWAY.current.afk) { if (rq.runnable) (SC.current.heldRuns ??= []).push({ rq, ln }); continue; } // DND: it comes up when you are back
      armRun(rq, ln);
    }
    if (seen.size > 500) SC.current.ownerSeen = new Set([...seen].slice(-200));
  }
  /** Why the owner route said no, in plain words. */
  function ownerRunRefusal(d) {
    if (d.code === 'owner_only') return 'only an owner of this org can decide this run request, and this login is not one';
    if (d.code === 'direct_login_only') return 'only a person signed in directly (not an agent, attach lease or service) can decide it';
    if (d.code === 'own_request') return 'a run request cannot be decided by the person who sent it';
    if (d.code === 'expired') return 'it expired on the server before it was decided';
    if (d.code === 'step_up_required') return 'the server did not accept a step-up PIN for this request, so nothing was approved';
    if (d.code === 'witness_failed') return 'the approval could not be recorded as evidence, so it was not approved; try again shortly';
    if (d.code === 'not_owner_decided') return 'this one is decided by the person holding its slot, in their own window';
    if (d.code === 'owner_check_unavailable') return 'the server could not check your org role; try again';
    return runRefusal(d);
  }
  /**
   * y on an owner card: read pending again (it must still be waiting, with the hash the owner was shown), a step-up PIN
   * bound to run_request:<id> on the existing PIN card, then ONE claim (POST decide). Only the command the 200 carried
   * runs, here, after its sha256 is checked against the claim and the card (ownerRunClaim.js, shared with the CLI); the
   * result goes back through the run result route, as every recorded run does. Nothing runs before a 2xx.
   */
  async function ownerRunHere(ra) {
    const id = ra.id; const win = windowInfo({ env });
    const stop = (line) => { if (R.current.closed) return; say(line, 'warn'); bump(n => n + 1); pumpRunQueue(); };
    if (isWebPty(env)) return stop(`Not run: ${SHELL_REFUSED}. Run it from your own terminal.`);
    if (scriptChanged(ra)) return stop(scriptChangedLine(ra));
    try {
      const pend = await api.ownerRunPending();
      if (R.current.closed) return undefined;
      if (!pend?.ok) return stop(`Not run: ${ownerRunRefusal(pend || {})}.`);
      const row = (pend.rows || []).find((x) => x?.id === id);
      if (!row) return stop('Not run: it is no longer waiting for an owner (decided in another window, expired, or withdrawn).');
      if (!ra.commandHash || ra.commandHash !== commandHashOf(ra.cmd) || row.command_hash !== ra.commandHash) return stop('Not run: the request changed since it was shown to you.');
      const pin = await SU.current.request({ scope: 'approve', bind: `run_request:${id}`, orgId: api.orgId?.() || null, subject: { line1: `run ${ra.who}'s command here: ${whole(ra.cmd)}`, raisedBy: ra.who, risk: 'high' } });
      if (R.current.closed) return undefined;
      if (!pin.ok) return stop(`Not run: ${declinedText(pin.reason)}.`);
      let refused = null;
      const out = await claimAndRun({
        claim: async () => {
          const d = await api.ownerRunDecide(id, { decision: 'y', window: win }, { stepUp: { 'x-step-up-token': pin.token } });
          if (!d?.ok) { refused = d || { message: 'refused' }; throw new Error('refused'); }
          return d;
        },
        run: (cmd) => new Promise((resolve) => {
          say(`$ ${cmd}`, 'accent');
          say(`Running ${ra.who}'s command in your shell, with this terminal handed over. Quox comes back when it ends.`, 'dim');
          setTimeout(() => {
            if (R.current.closed || R.current.exiting) { resolve({ error: 'not run: the window closed before it started', ms: 0 }); return; }
            let cap = null; if (!neverCapture(ra)) { try { cap = runCapture({ ...ra, cmd }); } catch { cap = null; } }
            const r = handOverRun({ cmd, env, cwd: realCwd(), stdout, setRawMode: isRawModeSupported ? setRawMode : null, spawn: runSpawn, resume: mouseResume(), capture: cap });
            transcript?.bang?.(cmd, r.error ? 'error' : (r.signal || r.code));
            resolve(r);
          }, runHandOverDelayMs);
        }),
        report: async (body) => { const d = await api.slotRunResult(ra.slot, id, { ...body, output: body.output ?? null, output_truncated: Boolean(body.output_truncated), from: myLabel() || undefined }); if (!d?.ok) throw new Error(runRefusal(d || {})); },
        expectedHash: commandHashOf(ra.cmd), // the command the owner was shown
        window: win,
      }).catch((e) => { if (refused) return { refused }; throw e; });
      if (R.current.closed) return undefined;
      if (out.refused) return stop(`Not run: ${ownerRunRefusal(out.refused)}.`);
      if (!out.ran) return stop(`Not run: ${out.problem}.`);
      const r = out.result || {};
      say(`${ra.who}'s command: ${runFooter({ ms: 0, ...r })}`, !r.error && !r.signal && r.code === 0 ? 'ok' : 'warn');
      if (out.reportError) say(`Could not send the result back to ${ra.who}: ${out.reportError.message || 'failed'}.`, 'warn');
      else say(`↩ Sent the result back to ${ra.who}: ${r.output != null ? 'exit code and the last of the output (secrets redacted)' : 'exit code only (output is not captured on this system)'}.`, 'ok');
      bump(n => n + 1); pumpRunQueue();
    } catch (e) { stop(`Not run: could not reach Quox to record it (${e?.message || 'failed'}).`); }
    return undefined;
  }
  /** n on an owner card: decline it on the server (no PIN). */
  function ownerDecline(ra) {
    if (!api.ownerRunDecide) return;
    api.ownerRunDecide(ra.id, { decision: 'n', window: windowInfo({ env }) }).then((d) => {
      if (R.current.closed) return;
      if (d?.ok) say(`${ra.who} was told you declined it.`, 'dim');
      else say(`Could not record the decline: ${ownerRunRefusal(d || {})}.`, 'warn');
      bump(n => n + 1);
    }, () => {});
  }
  React.useEffect(() => {
    const every = ownerRunPollMs ?? presencePollMs;
    if (blocked || demoLabel || !api.ownerRunPending || !(every > 0)) return undefined;
    let live = true; let stopped = false; let failedSaid = null;
    const tick = () => {
      if (!live || stopped || R.current.closed || WHO.current.agentLogin) return; // an agent login never decides these
      api.ownerRunPending().then((d) => {
        if (!live) return;
        if (d && !d.ok && (d.legacy || d.status === 403 || d.status === 404)) stopped = true; // not an owner, or an older server: stop asking
        takeOwnerPending(d);
        failedSaid = null;
      }).catch((e) => { // VULCAN LOW: a throw while taking the rows is one line, never an unhandled rejection that ends the window
        const msg = String(e?.message || e || 'failed').replace(/\s+/g, ' ').slice(0, 160);
        if (!live || R.current.closed || failedSaid === msg) return;
        failedSaid = msg; say(`Could not read the run requests waiting for an owner: ${msg}`, 'warn'); bump(n => n + 1);
      });
    };
    tick();
    const t = setInterval(tick, every); t.unref?.();
    return () => { live = false; clearInterval(t); };
  }, [blocked]); // DEVSUITE-SLOTS-23: a window started signed out starts this after /login
  // AS-24 (owner 2026-11-24: the bar said "nothing waiting" beside 5 run requests on his hitl slot): read the run requests
  // pending on the server for this person (decider = you), whichever window or slot they went to. A failed read is said on
  // the bar ("? could not check run requests"), never an all-clear; a last good read stands until a newer one.
  React.useEffect(() => {
    if (blocked || demoLabel || !api.runRequests || !(serverRunsPollMs > 0)) return undefined;
    let live = true; let busy = false;
    const same = (a, b) => (a?.error || null) === (b?.error || null) && (a?.rows || []).map((x) => x.id).join() === (b?.rows || []).map((x) => x.id).join();
    const tick = () => {
      if (!live || busy || R.current.closed || BL.current || WHO.current.agentLogin) return;
      const me = api.myIdentities ? api.myIdentities() : [];
      if (!me.length) return; // no identity to match the decider against: nothing is claimed either way
      busy = true;
      const orgAt = waitOrgId(); // AS-24 one org scope: a read that lands after an org switch belongs to the old org
      Promise.resolve().then(() => api.runRequests({ status: 'pending', limit: 200 })).then((rows) => {
        if (!live || orgAt !== waitOrgId()) return;
        const next = { rows: pendingRunsForMe(rows, { me }), error: null, at: Date.now(), orgId: orgAt };
        const prev = SC.current.serverRuns; SC.current.serverRuns = next;
        if (!same(prev, next)) bump(n => n + 1);
      }, (e) => {
        if (!live || orgAt !== waitOrgId()) return;
        const prev = SC.current.serverRuns?.orgId === orgAt ? SC.current.serverRuns : null;
        const next = { rows: prev?.rows || [], error: String(e?.message || e || 'failed').replace(/\s+/g, ' ').slice(0, 120), at: prev?.at || null, orgId: orgAt };
        SC.current.serverRuns = next;
        if (!same(prev, next)) bump(n => n + 1);
      }).finally(() => { busy = false; });
    };
    tick();
    SC.current.serverRunsTick = tick; // AS-24: an org switch re-reads at once instead of waiting a poll
    const t = setInterval(tick, serverRunsPollMs); t.unref?.();
    return () => { live = false; SC.current.serverRunsTick = null; clearInterval(t); };
  }, [blocked]); // DEVSUITE-SLOTS-23: same, after /login
  // Scripts (live gap 2026-11-11): the file a request runs, read as this window (cwd) will run it; checked again before it runs.
  function readScriptHere(p) { return readRunScript(p, { cwd: realCwd() }); }
  function scriptChanged(ra) { if (!ra?.script?.ok) return false; const now = readScriptHere(ra.script.path); return !now.ok || now.sha256 !== ra.script.sha256; }
  const scriptChangedLine = (ra) => `Not run: ${ra.script.path} changed since it was shown to you (or can no longer be read). Ask ${ra.who} to send it again.`;
  /** Show the request (the full command, always) and, when it may run, arm the y/N/c ask for RUN_TTL_MS. One at a time: a second one waits. */
  function armRun(rq, ln, m = null) {
    if (!rq.runnable && rq.otherOrg && m && runNow() < rq.expiresAt) { // QUOXON ONE-PROMPT (owner 2026-11-13 12:20): held for its org, listed by /waiting, offered after /org switch
      const held = (SC.current.orgHeld ??= []).filter((x) => x.rq.id !== rq.id);
      held.push({ rq, ln, m }); SC.current.orgHeld = held.slice(-20);
      if (!orgInfo(rq.fromOrg)) refreshOrgNames(); // quox#2102: the bar and /run name the org and the /org that opens it
    }
    if (rq.runnable) {
      const prev = SC.current.runAsk;
      const q = (SC.current.runQueue ??= []);
      const resent = `${rq.who} sent the same run request again; this one replaces its earlier one, which was not run.`;
      // QUOXON RUN-REQUEST queue (live 2026-11-11 21:24): only the SAME sender re-sending the SAME command replaces its
      // own earlier request (queued or open); another sender's request never displaces one, it queues behind it.
      const qi = q.findIndex((x) => sameRunResend(x.rq, rq));
      if (qi >= 0) {
        q[qi] = { rq, ln };
        dispatch({ type: 'slotmsg', line: ln });
        say(resent, 'warn');
        showRunWaiting();
        return;
      }
      const prevOpen = Boolean(prev && runNow() < prev.expiresAt);
      if (R.current.pendingWalk && !prevOpen && !SC.current.runEdit) { // QUOXON ONE-PROMPT: a walkthrough card is the open prompt; this one waits, never answerable beside it
        q.push({ rq, ln });
        dispatch({ type: 'slotmsg', line: ln });
        say(`${q.length} more waiting: ${q.map((x) => `${x.rq.who} run request`).join(', ')}`, 'dim');
        return;
      }
      if (prevOpen && !SC.current.runEdit && sameRunResend(prev, rq)) {
        say(resent, 'warn');
        settleRun(prev, { kind: 'closed' });
        SC.current.runAsk = null;
      } else if (prevOpen || SC.current.runEdit) { // QUOXON RUN-REQUEST: never replace the open one; queue this one behind it
        q.push({ rq, ln });
        dispatch({ type: 'slotmsg', line: ln });
        say(`${rq.who} also asks you to run a command. It waits until you answer the open one (${q.length} waiting).`, 'warn');
        showRunWaiting();
        return;
      } else if (prev) settleRun(prev, { kind: 'closed' });
      rq = { ...rq, askId: `run-${++askSeq.current}`, waiting: q.map((x) => x.rq.who) };
      { const k = K.current; const held = k.lastKeyAt != null && Date.now() - k.lastKeyAt < HELD_WINDOW_MS ? k.lastKeyCh : null; // RUN-KEYSTROKE: the key already down as the card opened stays dead (approvalKeyAllowed)
        SC.current.runAsk = { ...rq, at: Date.now(), ln, heldKey: held }; }
      (SC.current.runCards ??= new Map()).set(rq.askId, rq); // held live until settled (see commitLimit)
    }
    // QUOXON ONE-PROMPT; transcript review 2026-11-14 (HIGH): the ANSWERING marker is drawn on the live card, so it
    // goes when the card settles (answered or expired), never left in scrollback beside an expired request
    if (rq.runnable) rq = { ...rq, answering: `▶ ANSWERING: ${rq.who} run request (${rq.ownerRouted ? (rq.ownerOk ? `owner decides, ${rq.danger ? 'run or n' : 'y or n'}` : 'owner decides') : runCardKeys(rq)})` };
    const show = () => dispatch({ type: 'slotmsg', line: { ...ln, run: rq } });
    show();
    if (rq.runnable) R.current.lastAsk = { text: '', question: `Run \`${rq.cmd}\` (${rq.who} asked: ${rq.why || 'no reason given'})?`, redo: show };
  }
  /** QUOXON RUN-REQUEST queue: the open card shows how many requests (and whose) wait behind it. */
  function showRunWaiting() {
    const ra = SC.current.runAsk; if (!ra?.askId) return;
    dispatch({ type: 'slotmsg.waiting', askId: ra.askId, waiting: (SC.current.runQueue || []).map((x) => x.rq.who) });
  }
  const runAskOpen = () => Boolean(SC.current.runAsk && runNow() < SC.current.runAsk.expiresAt); // one clock: the run-ask clock decides open and expired alike
  /** QUOXON RUN-REQUEST: the next waiting run request comes up once nothing is open (held ones only after do not disturb ends). */
  function pumpRunQueue() {
    if (R.current.closed || runAskOpen() || SC.current.runEdit || R.current.pendingWalk) return; // QUOXON ONE-PROMPT: an open walk card holds the queue
    if (!AWAY.current.afk && SC.current.heldRuns?.length) { (SC.current.runQueue ??= []).push(...SC.current.heldRuns); SC.current.heldRuns = []; }
    if (SC.current.orgHeld?.length) { // QUOXON ONE-PROMPT: an org-held request whose org this window is now in comes up (it keeps its first clock)
      const keep = [];
      for (const x of SC.current.orgHeld) {
        if (runNow() >= x.rq.expiresAt) continue;
        const now = mkRun(x.m);
        if (now?.runnable) (SC.current.runQueue ??= []).push({ rq: { ...now, expiresAt: x.rq.expiresAt }, ln: x.ln }); else keep.push(x);
      }
      SC.current.orgHeld = keep;
    }
    const q = SC.current.runQueue || [];
    while (q.length) {
      const nx = q.shift();
      if (runNow() >= nx.rq.expiresAt) { say(`⌛ ${nx.rq.who}'s run request expired while it waited (${runLastsNote(nx.rq)}). Not run: ${whole(nx.rq.cmd)}`, 'warn'); continue; }
      armRun(nx.rq, nx.ln); return;
    }
    const w = SC.current.wakeWaiting; // QUOXON ONE-PROMPT: a wake ask that waited opens once nothing else is open
    if (w) { SC.current.wakeWaiting = null; openWake(w); }
  }
  /** Why the server said no, in plain words. */
  function runRefusal(d, id = null) {
    if (d.code === 'own_request') return 'this request was sent from your own login, and a request cannot be run by the login that sent it. Send it from the session\'s own identity (quox -p resident ...)';
    if (d.code === 'expired') return 'it expired on the server (run requests last 10 minutes)';
    if (d.code === 'already_decided') return `it was already ${d.state || 'answered'}, in another window or by the sender`;
    if (d.code === 'human_only') return 'this window is signed in as an agent, and only a person can run a run request';
    if (d.code === 'run_request_not_found') return 'the server has no such request in this org';
    if (d.code === 'not_decider') return 'only the person holding the slot it was sent to can run or decline it, and that is not this login';
    if (d.code === 'superseded') return 'it was replaced by a newer copy from its sender; answer that one';
    if (d.code === 'not_rerunnable') return 'a failed background run can be run again here once, within 10 minutes of its result, and this one cannot';
    if (d.code === 'step_up_required') return 'it needs your step-up PIN, and none was given';
    if (d.code === 'step_up_declined') return d.message || 'a person has not confirmed this';
    if (d.code === 'owner_decides') return ownerOnlyLine(id); // QUOXIDENTITY AS-10(e), VULCAN: never a dead end
    return `${d.status ? `HTTP ${d.status}: ` : ''}${d.message || 'refused'}`;
  }
  const recordable = (ra) => Boolean(ra?.editable && ra.slot && ra.id && api.slotRunDecide);
  /** n: tell the server (and so the sender) it was declined. */
  function declineRun(ra) {
    if (!recordable(ra)) return;
    api.slotRunDecide(ra.slot, ra.id, { decision: 'decline', from: myLabel() || undefined }).then((d) => {
      if (R.current.closed) return;
      if (d.ok) say(`${ra.who} was told you declined it.`, 'dim');
      else if (d.code === 'owner_decides') say(`Not declined here. ${ownerOnlyLine(ra.id)}`, 'warn');
      else if (!d.legacy) say(`Could not record the decline: ${runRefusal(d)}.`, 'warn');
    }, () => {});
  }
  /** ASK-SETTLE: history may go to <Static> (scrollback, immutable) only up to the first armed run card. */
  function commitLimit(s0) {
    // QLOOP-LIVE: a running loop's card is drawn pinned above the composer, so it never holds the history after it live (that re-laid-out every later row on every card tick); syncStatic defers the card itself until it settles
    const held = SC.current.runCards;
    if (held?.size) for (let i = committedRef.current; i < s0.history.length; i++) { const r = s0.history[i]?.line?.run; if (r?.askId && !r.settled && held.has(r.askId)) return i; }
    return s0.history.length;
  }
  /**
   * y: hand the terminal to the user's own shell for the command (like /restart's hand-over), then resume. Never the model.
   * QUOXON RUN-REQUEST: a recorded request is decided on the server FIRST (the one gate: human only, not the sender,
   * once, before expiry); only an ok runs it. The exit code and the redacted output tail then go back to the sender.
   */
  function runSlotCommand(ra) {
    if (isWebPty(env)) { say(`Not run: ${SHELL_REFUSED}. Run it from your own terminal.`, 'warn'); declineRun(ra); bump(n => n + 1); pumpRunQueue(); return undefined; } // VULCAN FND_01M7GYHTWE6BD950ZVVFWSQD1E
    if (R.current.bang && ra.rerun) { // VULCAN LOW: the offer comes back re-armed (arm window from now, the key still held kept dead), never bare
      const k = K.current; const t0 = Date.now(); const held = k.lastKeyAt != null && t0 - k.lastKeyAt < HELD_WINDOW_MS ? k.lastKeyCh : null;
      SC.current.rerunOffer = { ra, expiresAt: ra.rerunExpiresAt, armedAt: Math.max(t0, ra.rerunArmedAt ?? 0), heldKey: held ?? ra.rerunHeldKey ?? null, startOk: false };
      return say('A command is still running. Ctrl+C stops it, then press r again.', 'warn');
    }
    if (R.current.bang && ra.mode !== 'background') { SC.current.runAsk = ra; return say('A command is still running. Ctrl+C stops it, then answer again.', 'warn'); }
    if (scriptChanged(ra)) { say(scriptChangedLine(ra), 'warn'); declineRun(ra); bump(n => n + 1); pumpRunQueue(); return undefined; }
    const go = () => { // only ever after the server recorded the approval AND witnessed it (decide ok); see the evidence guard tests
      const recorded = true;
      say(`$ ${ra.cmd}`, 'accent');
      if (ra.mode === 'background') { // QUOXON RUN-REQUEST (owner 2026-11-11): y runs it detached; this terminal stays yours
        if (scriptChanged(ra)) { say(scriptChangedLine(ra), 'warn'); reportRun(ra, { error: 'not run: the file it runs changed after it was approved', ms: 0 }); bump(n => n + 1); pumpRunQueue(); return; }
        const n = (SC.current.bgSeq = (SC.current.bgSeq || 0) + 1); const id = `r${n}`;
        const entry = { id, who: ra.who, cmd: ra.cmd, ra, startedAt: Date.now(), state: 'running', result: null, handle: null };
        (SC.current.bg ??= new Map()).set(id, entry);
        entry.handle = runBackground({ id, cmd: ra.cmd, cwd: realCwd(), env, onExit: (r) => bgFinished(entry, r) });
        if (entry.state === 'running') say(`◐ Running ${ra.who}'s command in the background (${id}). This terminal stays yours: ${mark('/runs')} lists runs, ${mark(`/runs ${id}`)} shows its output, ${mark(`/runs kill ${id}`)} stops it.`, 'dim');
        bump(k => k + 1); pumpRunQueue();
        return;
      }
      say(`Running ${ra.who}'s command in your shell, with this terminal handed over. Quox comes back when it ends.`, 'dim');
      setTimeout(() => {
        if (R.current.closed || R.current.exiting) return;
        if (scriptChanged(ra)) { say(scriptChangedLine(ra), 'warn'); if (recorded) reportRun(ra, { error: 'not run: the file it runs changed after it was approved', ms: 0 }); bump(n => n + 1); pumpRunQueue(); return; }
        let cap = null;
        if (recorded && !neverCapture(ra)) { try { cap = runCapture(ra); } catch { cap = null; } }
        const r = handOverRun({ cmd: ra.cmd, env, cwd: realCwd(), stdout, setRawMode: isRawModeSupported ? setRawMode : null, spawn: runSpawn, resume: mouseResume(), capture: cap });
        transcript?.bang?.(ra.cmd, r.error ? 'error' : (r.signal || r.code));
        say(`${ra.who}'s command: ${runFooter(r)}`, !r.error && !r.signal && r.code === 0 ? 'ok' : 'warn');
        bump(n => n + 1);
        if (recorded) reportRun(ra, r);
        pumpRunQueue();
      }, runHandOverDelayMs);
    };
    // No run without evidence (owner 2026-11-11): a window that cannot record the decision on the server never runs it.
    if (!recordable(ra)) { refuseUnrecorded(ra, 'this window cannot record run requests'); return undefined; }
    // VULCAN: a run needs a person's step-up PIN (the server refuses without a live token). Any live token is sent; on
    // step_up_required the PIN card opens and the decide is retried once. The token is kept for the step-up window,
    // so the next card inside it does not ask again. A decline never asks.
    // RUN-TTY: a rerun (r after a background run stopped at a prompt) is its own decision: the server allows it once, for
    // the person who approved it, with the same step-up, and records it before anything runs. It runs the approved command.
    const runBody = ra.rerun ? { decision: 'rerun', from: myLabel() || undefined } : { decision: 'run', cmd: ra.cmd, mode: ra.mode === 'background' ? 'background' : 'interactive', from: myLabel() || undefined, ...(ra.script?.ok ? { script_path: ra.script.abs, script_sha256: ra.script.sha256 } : {}) };
    const decideRun = async () => {
      if (ra.rerun) { // VULCAN (2026-11-14): a rerun hands over the terminal, so it always asks for a FRESH PIN; a cached token never carries it
        SU.current.drop('approve');
        const pin = await SU.current.request({ scope: 'approve', fresh: true, orgId: api.orgId?.() || null, subject: { line1: `run ${ra.who}'s command again, here: ${whole(ra.cmd)}`, raisedBy: ra.who, risk: 'high' } });
        if (!pin.ok) return { ok: false, code: 'step_up_declined', message: declinedText(pin.reason) };
        return api.slotRunDecide(ra.slot, ra.id, runBody, { stepUp: { 'x-step-up-token': pin.token } });
      }
      const live = SU.current.headers('approve');
      const first = await (Object.keys(live).length ? api.slotRunDecide(ra.slot, ra.id, runBody, { stepUp: live }) : api.slotRunDecide(ra.slot, ra.id, runBody));
      if (first.ok || !(first.status === 403 && first.code === 'step_up_required')) return first;
      SU.current.drop('approve'); // a stale or mismatched token must not be reused
      const pin = await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject: { line1: `run ${ra.who}'s command: ${whole(ra.cmd)}`, raisedBy: ra.who, risk: ra.danger ? 'high' : null } });
      if (!pin.ok) return { ok: false, code: 'step_up_declined', message: declinedText(pin.reason) };
      return api.slotRunDecide(ra.slot, ra.id, runBody, { stepUp: { 'x-step-up-token': pin.token } });
    };
    decideRun().then((d) => {
      if (R.current.closed) return;
      if (d.ok && d.runRequest?.ran_cmd != null) { // VULCAN LOW: what runs is the command the server recorded, never the local copy
        const served = String(d.runRequest.ran_cmd); const bad = runCmdProblem(served);
        if (bad) { say(`Not run: the command the server recorded is not one plain line (${bad}).`, 'warn'); bump(n => n + 1); pumpRunQueue(); return undefined; }
        ra = { ...ra, cmd: served };
      }
      if (d.ok) return go();
      if (d.legacy) { refuseUnrecorded(ra, 'this server cannot record run requests yet'); return undefined; } // fail closed (coordinator 2026-11-11)
      if (d.code === 'owner_decides') { say(`Not run here. ${ownerOnlyLine(ra.id)}`, 'warn'); bump(n => n + 1); pumpRunQueue(); return undefined; } // QUOXIDENTITY AS-10(e), VULCAN: say what to do
      say(`Not run: ${runRefusal(d)}.`, 'warn'); bump(n => n + 1); pumpRunQueue();
      return undefined;
    }, (e) => { if (!R.current.closed) { say(`Not run: could not reach Quox to record it (${e?.message || 'failed'}).`, 'warn'); pumpRunQueue(); } });
    return undefined;
  }
  /** Fail closed: nothing runs without a server record; the human is shown the command to run by hand, the asker is told. */
  function refuseUnrecorded(ra, why) {
    say(`Not run: ${why}; run it yourself if you want: ${ra.cmd}`, 'warn'); bump(n => n + 1);
    const to = ra.fromSlot || ra.slot;
    if (to && api.slotSay) Promise.resolve(api.slotSay(to, `↷ Your run request was not run: ${why}, so ${myDisplay() || 'the owner'} was shown the command to run by hand instead.`, { from: myLabel() || null })).catch(() => {});
    pumpRunQueue();
  }
  /** After a recorded run: exit code, signal, duration and the cleaned, redacted output tail go back to the sender. */
  function reportRun(ra, r) {
    if (!api.slotRunResult) return;
    api.slotRunResult(ra.slot, ra.id, { exit_code: Number.isInteger(r.code) ? r.code : null, signal: r.signal || null, duration_ms: r.ms, output: r.output ?? null, output_truncated: Boolean(r.truncated), ...(r.error ? { error: r.error } : {}), ...(r.interaction ? { needs_interaction: true } : {}), from: myLabel() || undefined })
      .then((d) => {
        if (R.current.closed) return;
        if (d.ok) say(`↩ Sent the result back to ${ra.who}: ${r.output != null ? 'exit code and the last of the output (secrets redacted)' : 'exit code only (output is not captured on this system)'}.`, 'ok');
        else say(`Could not send the result back to ${ra.who}: ${runRefusal(d)}.`, 'warn');
        bump(n => n + 1);
      }, () => {});
  }
  /** A background run ended: one notice (exit, duration, the last lines), and the result goes back to the sender. */
  function bgFinished(entry, r) {
    entry.state = r.error ? 'failed' : r.signal ? 'killed' : 'done'; entry.result = r; entry.endedAt = Date.now();
    const ra = entry.ra;
    if (R.current.closed || SC.current.unmounted) { reportRun(ra, r); return; } // ended with the window (quit): the result still goes back
    transcript?.bang?.(ra.cmd, r.error ? 'error' : (r.signal || r.code));
    const ok = !r.error && !r.signal && r.code === 0;
    if (r.interaction && !ok) {
      // RUN-TTY: only the owner's key runs it again, here (never automatically), and only while the server allows it.
      const offer = recordable(ra);
      // VULCAN: the offer arms like an approval card: keys inside APPROVAL_ARM_MS, a key already down, or a repeat never answer it
      const k = K.current; const t0 = Date.now();
      if (offer) SC.current.rerunOffer = { ra: { ...ra, mode: 'interactive', rerun: true }, expiresAt: runNow() + RUN_TTL_MS, armedAt: t0, heldKey: k.lastKeyAt != null && t0 - k.lastKeyAt < HELD_WINDOW_MS ? k.lastKeyCh : null, startOk: false };
      const how = !offer ? '' : ra.danger ? '; this needs your terminal, type run here to run it there' : '; this needs your terminal, press r to run it there';
      say(`✖ ${ra.who}'s command needed interaction: rerun with r. It stopped at: ${String(r.interaction).replace(/[.\s]+$/, '')}${how}. ${ra.who} is asked to send it again marked --interactive, so its card offers r first. ${mark(`/runs ${entry.id}`)}`, 'warn');
    } else say(`${ok ? '✔' : '✖'} ${ra.who}'s command ${ok ? 'finished' : 'failed'} in the background: ${runFooter(r)} · ${mark(`/runs ${entry.id}`)}`, ok ? 'ok' : 'warn');
    const tail = String(r.output || '').split('\n').filter((l) => l.trim()).slice(-5);
    for (const l of tail) say(`  ${whole(l)}`);
    reportRun(ra, r);
    bump(n => n + 1);
  }
  const bgRunning = () => [...(SC.current.bg?.values() || [])].filter((e) => e.state === 'running');
  /** The live line above the composer while background runs go on: "◐ VULCAN's command running · 2m · /runs". */
  function bgRunLine() {
    const rs = bgRunning(); if (!rs.length) return null;
    const t = rs.length === 1 ? `◐ ${rs[0].who}'s command running · ${elapsedText(Date.now() - rs[0].startedAt)} · /runs` : `◐ ${rs.length} commands running · /runs`;
    return h(Box, { key: 'bg-runs', paddingLeft: 2 }, h(Text, { color: c('warn'), bold: true, wrap: 'truncate-end' }, clip(t, cols - 2)));
  }
  /** For the status bar: an open run-request card and how many wait behind it (never "nothing waiting" beside one). */
  /** QUOXON ONE-PROMPT (owner 2026-11-13: "How am I supposed to get it to display what's waiting? They are not in approvals?"):
   * /waiting lists everything waiting for you in the order it opens, approvals and run requests together, each with who
   * asks and its org; a run request held because it came from another org says so and names the switch command. Read only. */
  async function showWaiting() {
    const orgNow = R.current.orgId ?? api.orgId?.() ?? null;
    let orgs = []; try { orgs = api.orgs ? await api.orgs() : []; } catch { orgs = []; }
    learnOrgs(orgs);
    const orgOf = (id) => { if (!id) return orgShown() || 'this org'; const o = (Array.isArray(orgs) ? orgs : []).find((x) => x?.id === id); return o?.name || o?.slug || (id === orgNow ? (orgShown() || id) : id); };
    const here = orgOf(orgNow);
    let items = []; let err = null;
    const orgAt = waitOrgId();
    try { items = api.approvals ? await api.approvals() : []; } catch (e) { err = whole(String(e?.message || e)); }
    if (!err) items = setApprovalsRead(items, orgAt) || []; // AS-24: lists exactly what the bar counts, from this same read
    let others = []; try { others = api.otherOrgApprovals ? crossOrgTuiLines(await api.otherOrgApprovals()) : []; } catch { others = []; }
    const cmdOf = (rq) => `\`${whole(rq.cmd)}\``;
    const whoOfItem = (it) => (isDecision(it) ? (it.payload?.session || it.payload?.agent || approvalSourceLabel(it)) : approvalSourceLabel(it));
    const titleOf = (it) => `"${whole(decodeEntities(String(it.title || approvalWhat(it) || it.id)).replace(/\s+/g, ' '))}"`;
    const W = R.current.pendingWalk; const ra = runAskOpen() ? SC.current.runAsk : null;
    let open = null;
    if (W?.card && W.label) open = `${W.label} · ${titleOf(W.items[W.current])} · ${here}`;
    else if (ra) open = `${ra.who} run request (${runCardKeys(ra)}) · ${cmdOf(ra)} · ${orgOf(ra.fromOrg)}`;
    else if (R.current.wakeAsk) open = `wake ${R.current.wakeAsk.slot} (y or n)`;
    const next = [];
    const inWalk = new Set(W ? W.ids : []);
    if (W) for (const id of W.ids) { if (id === W.current || W.done.has(id)) continue; const it = W.items[id]; next.push(`${whoOfItem(it)} card · ${titleOf(it)} · ${it.__orgName || here}`); }
    const picks = runPicks(); const runNo = (rq) => { const i = picks.findIndex((p) => (p.rq || p.row) === rq); return i >= 0 ? ` · ${mark(`/run ${i + 1}`)}` : ''; }; // quox#2102: the number /run opens
    for (const x of SC.current.runQueue || []) next.push(`${x.rq.who} run request · ${cmdOf(x.rq)} · ${orgOf(x.rq.fromOrg)}${runNo(x.rq)}`);
    for (const x of serverRunsUnseen()) next.push(`${whole(String(x.requester_label || x.requester_identity || 'someone'))} run request · \`${whole(String(x.cmd || ''))}\` · slot ${whole(String(x.slot_name || '?'))} · ${here} · not open as a card in this window${runNo(x)}`);
    if (SC.current.wakeWaiting) next.push(`wake ${SC.current.wakeWaiting.slot} (y or n)`);
    const gone = walkAnsweredIds();
    for (const it of Array.isArray(items) ? items : []) { if (!it || inWalk.has(it.id) || gone.has(it.id)) continue; next.push(`${whoOfItem(it)} ${isDecision(it) ? 'question' : 'approval'} · ${titleOf(it)} · ${here} · opens with /approvals`); }
    const dnd = SC.current.heldRuns || []; const held = orgHeldLive();
    const collected = waitingTally().collected; // QUOXON: the same tally as the divider and the footer (waiting.js)
    if (!open && !next.length && !dnd.length && !held.length && !others.length && !collected && !err && !serverRunsHere()?.error) return say('Nothing waiting for you.', 'ok');
    say(`Waiting for you, in the order it opens (this window is in ${here}):`, 'warn');
    say(open ? `  ▶ open now: ${open}` : '  ▶ open now: nothing');
    next.forEach((l, i) => say(`  ${i + 1}. ${l}`));
    for (const x of dnd) say(`  · ${x.rq.who} run request · ${cmdOf(x.rq)} · held while do not disturb is on; it opens when you are back${runNo(x.rq)}`, 'dim');
    for (const x of held) { const from = orgOf(x.rq.fromOrg); say(`  · ${x.rq.who} run request · ${cmdOf(x.rq)} · held: it came from ${from} and this window is in ${here}. /org switch ${from} and it opens here.`, 'warn'); }
    for (const l of others) say(`  ${l}`, 'warn');
    if (collected) say(`  · ${collected} collected while do not disturb is on (messages and inbox items) · ${mark('/morningreport')}`, 'warn');
    if (err) say(`Could not read approvals (${err}); the list above may be missing some.`, 'warn');
    if (serverRunsHere()?.error) say(`Could not check run requests (${whole(serverRunsHere().error)}); the list above may be missing some.`, 'warn');
    armRunPick(picks);
    return undefined;
  }
  /** quox#2102: after a list that shows run requests not open as a card, a bare y opens the first one (never the turn). */
  function armRunPick(picks = runPicks()) {
    const i = picks.findIndex((p) => p.kind !== 'open');
    R.current.runPickAt = i >= 0 && !runAskOpen() ? { at: Date.now(), n: i + 1 } : null;
    if (R.current.runPickAt) say(`y opens ${mark(`/run ${i + 1}`)} (${pickWho(picks[i])}'s run request) as its card; nothing runs until you answer it.`, 'dim');
  }
  /** QUOXON (transcript review 2026-11-14): THE tally of what is waiting for you (waiting.js). The divider, the footer,
   *  /waiting and the restart line ("Still waiting for you") all read this, never their own count. */
  function waitingTally() {
    const s0 = S.current;
    const a = approvalsWaiting();
    return waitingNow({ notify: a.count == null ? s0.notify : { ...s0.notify, approvals: a.count }, local: a.cards.length, runs: runsWaiting(), asks: localAsksWaiting(), collected: AWAY.current.afk ? AWAY.current.col : null, serverRuns: serverRunsNow() });
  }
  /** AS-24 (owner transcript HIGH fp b9535716242e): the org this window's waiting model is scoped to. */
  function waitOrgId() { return R.current.orgId ?? api.orgId?.() ?? null; }
  /** AS-24: THE one writer of the approvals half of the waiting model. Every approvals read (the poll, /approvals,
   *  /waiting, the end of a walk) lands here, stamped with the org it was read in: a read that lands after an org switch
   *  is dropped. Returns the approvals waiting for you (approvalsForMe), or null when the read is of another org. */
  function setApprovalsRead(items, orgAt) {
    if (orgAt !== waitOrgId()) return null;
    const list = Array.isArray(items) ? items : [];
    const mine = approvalsForMe(list, { userId: api.userId?.() || null, selfIds: selfIds() });
    R.current.openItems = list; R.current.waitApprovals = { orgId: orgAt, mine };
    syncApprovalRows();
    dispatch({ type: 'notify', patch: { approvals: mine.length, error: null, slow: false } });
    return mine;
  }
  /** AS-24: the approvals waiting for you in THIS org (server read + approval cards on screen), or count null if unknown. */
  function approvalsWaiting() {
    const s0 = S.current;
    const cards = [...(s0.approvals || []), ...(s0.waiting || [])].filter((x) => x && !x.selfRaised); // yours wait on someone else
    const w = R.current.waitApprovals;
    if (!w || w.orgId !== waitOrgId()) return { count: null, rows: null, cards };
    const ids = new Set(w.mine.map((x) => x.id));
    const rows = [...w.mine];
    for (const c0 of cards) if (c0.inboxItemId && !ids.has(c0.inboxItemId)) { ids.add(c0.inboxItemId); rows.push({ id: c0.inboxItemId, title: c0.what || c0.tool, created_at: c0.askedAt || null }); }
    return { count: Math.max(rows.length, cards.length), rows, cards };
  }
  /** One line for /approvals: run requests are not approvals, so it says how many wait and the command that opens one.
   *  quox#2102 (owner 2026-12-04): it counts the ones pending on the server for you too, not only the ones armed here. */
  function runsWaitingLine() {
    const w = runsWaiting(); const picks = runPicks();
    const n = picks.filter((p) => p.kind !== 'held').length;
    const first = picks.findIndex((p) => p.kind !== 'held');
    const parts = [];
    if (n) parts.push(`${n} run request${n === 1 ? ' is' : 's are'} waiting${w.who ? ` (${w.who})` : ''}: /run ${first + 1} (or /waiting).`);
    if (w.held) {
      const o = w.heldOrg;
      parts.push(o ? `${w.held} run request${w.held === 1 ? '' : 's'} held for ${o.name || o.slug}: /org ${o.slug || o.name} (or /waiting).` : `${w.held} run request${w.held === 1 ? '' : 's'} held because ${w.held === 1 ? 'it' : 'they'} came from another org (/waiting names it).`);
    }
    return parts.length ? parts.join(' ') : null;
  }
  /** CLI-QUOXON-13 (owner 2026-12-05: /approvals said "Nothing waiting" while /waiting listed run requests): the run
   *  requests waiting for you as their own section of /approvals, numbered as /waiting and /run number them. Held-for-org
   *  ones are named by runsWaitingLine. -> lines ([] when none). */
  function runRequestsSection() {
    const lines = [];
    runPicks().forEach((p, i) => {
      if (p.kind === 'held') return;
      const note = p.kind === 'open' ? ' · open now' : p.kind === 'dnd' ? ' · held while do not disturb is on' : '';
      lines.push(`  ${i + 1}. ${pickWho(p)} run request · ${pickCmd(p)}${note} · ${mark(`/run ${i + 1}`)}`);
    });
    return lines.length ? ['Run requests:', ...lines] : [];
  }
  // ---- quox#2102: the names of your orgs, for "held for <org>: /org <slug>" (learned from api.orgs, never guessed) ----
  function learnOrgs(list) {
    const map = (SC.current.orgNames ??= new Map());
    for (const o of Array.isArray(list) ? list : []) if (o?.id) map.set(o.id, { name: o.name || null, slug: o.slug || null });
  }
  function orgInfo(id) { return id ? SC.current.orgNames?.get(id) || null : null; }
  function refreshOrgNames() {
    if (!api.orgs || SC.current.orgNamesBusy) return;
    SC.current.orgNamesBusy = true;
    Promise.resolve().then(() => api.orgs()).then((list) => { learnOrgs(list); if (!R.current.closed) bump(n => n + 1); }, () => {}).finally(() => { SC.current.orgNamesBusy = false; });
  }
  /** quox#2102: the run requests waiting for you, numbered as /waiting lists them (open, queued, pending on the server
   *  and not open here, held while do not disturb is on, held for another org). /run N opens number N. */
  function runPicks() {
    const out = [];
    if (runAskOpen()) out.push({ kind: 'open', rq: SC.current.runAsk });
    for (const x of SC.current.runQueue || []) out.push({ kind: 'queued', rq: x.rq, x });
    for (const row of serverRunsUnseen()) out.push({ kind: 'server', row });
    for (const x of SC.current.heldRuns || []) out.push({ kind: 'dnd', rq: x.rq, x });
    for (const x of orgHeldLive()) out.push({ kind: 'held', rq: x.rq, x });
    return out;
  }
  const pickWho = (p) => (p.row ? whole(String(p.row.requester_label || p.row.requester_identity || 'someone')) : p.rq.who);
  const pickCmd = (p) => `\`${whole(String(p.row ? p.row.cmd || '' : p.rq.cmd))}\``;
  /** quox#2102: /run [N] opens waiting run request N as its y/r/n card, the same card the queue arms. Opening is never
   *  answering: nothing runs until y or r on the card, and the server's decide call stays the one gate. */
  async function openRunRequest(arg) {
    R.current.runPickAt = null;
    const a = String(arg || '').trim();
    if (a && !/^\d+$/.test(a)) return say(`Usage: ${mark('/run')} or ${mark('/run N')} (N as /waiting numbers them). ${mark('/runs')} lists the ones running in the background.`, 'warn');
    const picks = runPicks();
    if (!picks.length) return say(`No run requests are waiting for you.${SC.current.bg?.size ? ` ${mark('/runs')} lists the ones running in the background.` : ''}`, 'ok');
    const n = a ? Number(a) : 1;
    const p = picks[n - 1];
    if (!p) return say(`No run request ${n}. ${picks.length} ${picks.length === 1 ? 'is' : 'are'} waiting: ${mark('/waiting')} lists them, ${mark('/run 1')} opens the first.`, 'warn');
    const who = pickWho(p);
    if (p.kind === 'open') { SC.current.runAsk?.ln && R.current.lastAsk?.redo?.(); return say(`${who}'s run request is the open card (${p.rq.danger ? 'run or n' : 'y, r or n'}): ${pickCmd(p)}.`, 'warn'); }
    if (p.kind === 'held') {
      if (!orgInfo(p.rq.fromOrg) && api.orgs) { try { learnOrgs(await api.orgs()); } catch { /* named by id below */ } }
      const o = orgInfo(p.rq.fromOrg);
      const nm = o?.name || o?.slug || p.rq.fromOrg || 'another org';
      return say(`${who}'s run request ${pickCmd(p)} is held for ${nm}: it came from there and this window is in ${orgShown() || 'another org'}. ${mark(`/org ${o?.slug || o?.name || p.rq.fromOrg}`)} switches this window and it opens.`, 'warn');
    }
    if (p.kind === 'queued') { // a walk card (or the run you are editing) is the open prompt; this one goes first after it
      const q = SC.current.runQueue || []; const i = q.indexOf(p.x);
      if (i > 0) { q.splice(i, 1); q.unshift(p.x); }
      pumpRunQueue();
      if (SC.current.runAsk?.id === p.rq.id && runAskOpen()) return undefined;
      return say(`${who}'s run request ${pickCmd(p)} opens next, as soon as you answer the card that is open now.`, 'warn');
    }
    if (p.kind === 'dnd') { // you asked for it by number: do not disturb does not hold it back any longer
      SC.current.heldRuns = (SC.current.heldRuns || []).filter((x) => x !== p.x);
      if (runNow() >= p.rq.expiresAt) return say(`⌛ ${who}'s run request expired while it waited (${runLastsNote(p.rq)}). Not run: ${pickCmd(p)}`, 'warn');
      armRun(p.rq, p.x.ln); return undefined;
    }
    // pending on the server, sent to a slot or window this one has not armed: the same card, from the server's row
    const row = p.row;
    const msg = ownerRowMessage(row);
    const base = mkRun(msg);
    if (!base) return say(`${who}'s run request could not be read as a command, so it is not offered. ${mark('/waiting')} lists it.`, 'warn');
    if (base.otherOrg) {
      if (!orgInfo(base.fromOrg) && api.orgs) { try { learnOrgs(await api.orgs()); } catch { /* named by id below */ } }
      const o = orgInfo(base.fromOrg);
      return say(`${who}'s run request ${pickCmd(p)} is held for ${o?.name || o?.slug || base.fromOrg}: ${mark(`/org ${o?.slug || o?.name || base.fromOrg}`)} switches this window and it opens.`, 'warn');
    }
    if (!base.runnable) return say(`Not offered: ${base.refuse}.`, 'warn');
    if (row.command_hash && commandHashOf(base.cmd) !== row.command_hash) return say(`Not offered: ${who}'s run request ${row.id} does not match its own hash, so it is not shown to decide and nothing ran.`, 'warn');
    const left = Date.parse(row.expires_at) - Date.now();
    const rq = { ...base, expiresAt: runNow() + (Number.isFinite(left) ? Math.max(0, left) : RUN_TTL_MS) };
    say(`Opening ${who}'s run request here (it was sent to slot ${whole(String(row.slot_name || '?'))}, not yet open in this window). Nothing runs until you answer the card; the server checks this login may run it.`, 'dim');
    armRun(rq, slotLine(msg));
    return undefined;
  }
  const orgHeldLive = () => (SC.current.orgHeld || []).filter((x) => runNow() < x.rq.expiresAt);
  const runsWaiting = () => { // QUOXON ONE-PROMPT: the footer names who asks and the key; held-for-org ones count too
    const open = runAskOpen() ? 1 : 0; const q = SC.current.runQueue || []; const held = orgHeldLive();
    const ra = open ? SC.current.runAsk : null;
    const ids = [ra?.id, ...q.map((x) => x?.rq?.id), ...held.map((x) => x?.rq?.id)].filter(Boolean); // AS-24: the server tally skips these
    return { open, queued: q.length, who: ra ? ra.who : (q[0]?.rq?.who || null), keys: ra ? runCardKeys(ra) : null, held: held.length, heldWho: held[0]?.rq?.who || null, heldOrg: held.length ? orgInfo(held[0].rq.fromOrg) : null, ids };
  };
  /** AS-24: run requests pending on the server for you (your slots' and the owner queue), from the last reads; null = no source. */
  function serverRunsNow() {
    const sr = serverRunsHere(); const op = SC.current.ownerPending?.orgId === waitOrgId() ? SC.current.ownerPending.ids : null; // AS-24: one org scope
    if (!sr && !op) return null;
    const ids = [...new Set([...(sr?.rows || []).map((x) => x.id), ...(op || [])])];
    return { ids, error: sr?.error || null };
  }
  /** AS-24: the server-pending run requests this window has not armed, for /waiting. */
  function serverRunsUnseen() {
    const here = new Set(runsWaiting().ids);
    return (serverRunsHere()?.rows || []).filter((x) => !here.has(x.id));
  }
  /** AS-24: the last run-request read, only while it is of the org this window is in. */
  function serverRunsHere() { const sr = SC.current.serverRuns; return sr && sr.orgId === waitOrgId() ? sr : null; }
  /** /runs, /runs <id>, /runs kill <id>: the background runs of this window. */
  function runsCommand(arg) {
    const all = [...(SC.current.bg?.values() || [])];
    const [a0, a1] = String(arg || '').trim().split(/\s+/).filter(Boolean);
    const find = (id) => (id ? SC.current.bg?.get(id.toLowerCase()) : null);
    if (!a0) {
      if (!all.length) return say(`No background runs in this window. y on a run request runs it in the background; r runs it here, interactive.`);
      say(`Background runs (${all.length}):`);
      for (const e of all.slice(-20)) {
        const st = e.state === 'running' ? `◐ running ${elapsedText(Date.now() - e.startedAt)}` : e.result?.error ? '✖ could not start' : e.result?.signal ? `✖ killed by ${e.result.signal}` : `${e.result?.code === 0 ? '✔' : '✖'} exit ${e.result?.code}`;
        say(`  ${e.id} ${st} · ${e.who} · ${whole(e.cmd)}`, e.state === 'running' ? 'warn' : undefined);
      }
      return say(`${mark('/runs <id>')} shows the output · ${mark('/runs kill <id>')} stops a run`);
    }
    if (a0 === 'kill') {
      const e = find(a1);
      if (!e) return say(`No background run ${a1 || ''} here. ${mark('/runs')} lists them.`, 'warn');
      if (e.state !== 'running') return say(`${e.id} is not running.`, 'warn');
      say(`Stopping ${e.id} (${e.who}'s command)…`, 'warn');
      e.handle?.kill?.();
      return undefined;
    }
    const e = find(a0);
    if (!e) return say(`No background run ${a0} here. ${mark('/runs')} lists them.`, 'warn');
    const log = e.handle?.logPath ? readRunLog(e.handle.logPath) : { error: 'no log', lines: [], cut: 0 };
    say(`${e.id} · ${e.who} · ${e.state === 'running' ? `running ${elapsedText(Date.now() - e.startedAt)}` : runFooter({ ...e.result, ms: e.result?.ms ?? 0 })} · $ ${e.cmd}`);
    if (log.error) return say(`Could not read its output: ${log.error}`, 'warn');
    if (log.cut) say(`… ${log.cut} earlier lines not shown (the whole log: ${e.handle.logPath})`);
    if (!log.lines.length) return say('(no output yet)');
    for (const l of log.lines) say(`  ${l}`);
    return undefined;
  }
  React.useEffect(() => {
    const t = setInterval(() => { if (bgRunning().length) bump(n => n + 1); }, 5000); // the running line's minutes tick
    t.unref?.();
    return () => { clearInterval(t); SC.current.unmounted = true; for (const e of SC.current.bg?.values() || []) if (e.state === 'running') { try { e.handle?.kill?.(); } catch { /* gone */ } } };
  }, []);
  /** Say whether the recipient is live; if it is, one gold line when no reply comes. Older servers send no presence. */
  function announceDelivery(slot, r) {
    const p = presenceLine(slot, r.presence, agoText);
    if (!p) return say(`✔ delivered to ${slot}`, 'ok');
    say(p.text, p.tone);
    const wait = SC.current.waits ??= new Map();
    clearTimeout(wait.get(slot)); wait.delete(slot);
    if (p.listening) {
      const t = setTimeout(() => { wait.delete(slot); if (R.current.closed) return; const heard = SC.current.heard?.get(String(slot).toLowerCase()); if (heard && Date.now() - heard < 10 * 60000) return; say(`no reply from ${slot} yet`, 'dim'); }, noReplyMs);
      t.unref?.(); wait.set(slot, t);
    } else if (r.presence?.state === 'not_listening') {
      // Transcript fp 6a482d60fe83 (2026-10-16): an attached window got nothing for 4 minutes after "not listening".
      // No reply within the wait: ONE wake ask for this message; y runs /poke <slot> (the keeper wake).
      const seenAt = r.presence.last_checked_in_at || null;
      const t = setTimeout(() => {
        wait.delete(slot);
        if (R.current.closed) return;
        openWake({ slot, seenAt });
      }, noReplyMs);
      t.unref?.(); wait.set(slot, t);
    }
    return undefined;
  }
  /** QUOXON ONE-PROMPT: the wake ask opens only when no walk card or run request is open; otherwise it waits as one muted line. */
  function openWake(w) {
    if (R.current.pendingWalk || runAskOpen() || SC.current.runEdit) { SC.current.wakeWaiting = w; say(`1 more waiting: ${w.slot} wake prompt`, 'dim'); return; }
    R.current.wakeAsk = { slot: w.slot, at: Date.now() };
    say(`▶ ANSWERING: wake ${w.slot} (y or n)`, 'accent');
    ask('Wake it now?', { action: `/poke ${w.slot}`, reason: `${w.slot} hasn't replied (not listening, ${w.seenAt ? `last checked in ${agoText(w.seenAt)}` : 'no check-in on record'})` });
  }
  /** SLOTS-REPLY2: after a send into slot X, also show X's holder's lines arriving in X (30 min). Own slot is already listened. */
  function watchReplies(slot, sent) {
    if (!api.slotStream || R.current.closed) return;
    SC.current.replyWatch ??= createReplyWatches({
      open: (nm, q, signal) => api.slotStream(nm, { since: q.since }, signal),
      wait: api.slotWait ? (nm, { since }) => api.slotWait(nm, { since }) : null,
      ttlMs: replyWatchMs,
      skipSlot: (nm) => nm === where.current.slot || SC.current.rooms?.has(nm),
      isMine: (m) => { const l = myLabel(); return Boolean(l && m?.from === l); },
      onReply: async (nm, m0) => {
        if (R.current.closed) return;
        let m = m0;
        if (!m0.from_slot && api.slots) { try { m = withSenderSlot(await api.slots(), m0); } catch { m = m0; } if (R.current.closed) return; }
        noteReply(m); noteSender(m);
        const ln = slotLine(m); const rq = mkRun(m);
        if (rq) armRun(rq, ln, m); else dispatch({ type: 'slotmsg', line: ln });
        AR.current.slotAt = Date.now(); // a reply just arrived: an auto restart waits while it is read
        rememberSender(m);
      },
    });
    SC.current.replyWatch.arm(slot, sent);
  }
  React.useEffect(() => () => { SC.current.replyWatch?.stop(); }, []);
  // SLOTS-REPLY2: every slotSay names the session this window checked its slot out as, so the server can stamp from_slot from its hold record.
  api.bindHolderSession?.(() => slotSession());
  /** Any inbound line from a slot we are waiting on cancels its "no reply" nudge. */
  function noteReply(m) {
    const heard = SC.current.heard ??= new Map();
    for (const k of [m?.from_slot, String(m?.from || '').split(' (')[0]]) if (k) heard.set(String(k).toLowerCase(), Date.now());
    const waits = SC.current.waits; if (!waits?.size) return;
    for (const [slot, t] of waits) if (isHolderLine(m, slot)) { clearTimeout(t); waits.delete(slot); } // case-insensitive: LUCID is the holder of lucid
  }
  /** @slot, /say, /send: straight to the slot, no model turn, signed as this window; prints once delivered. */
  // A typed slot name resolved against the org's slots ignoring case, hyphens, underscores and spaces; else as typed.
  async function canonSlot(nm, { senders = false } = {}) {
    return (await sayTarget(nm, { senders })).slot;
  }
  /** /compact <slot> and /slot compact <slot>: ask the session holding that slot to compact (quox slot control <slot> compact --wait). */
  async function compactSlot(nm) {
    if (!api.slotControl) return say('Compacting another session is not available in this mode.', 'warn');
    let slot = nm;
    try { slot = (await canonSlot(nm)) || nm; } catch { slot = nm; }
    say(`Asking ${slot} to compact (its keeper acks within 40s)…`, 'dim');
    const r = await api.slotControl(slot, 'compact', { wait: true });
    for (const l of slotCompactLines(slot, r)) say(l.text, l.tone);
    return undefined;
  }
  /** SLOTS-REPLY: names that recently spoke here with a verified slot (from_slot); /say <that name> reaches the slot. */
  function noteSender(m) {
    if (!m?.from || !m?.from_slot) return;
    const list = SC.current.senders ??= [];
    list.push({ from: m.from, from_slot: m.from_slot });
    if (list.length > 200) list.splice(0, list.length - 200);
  }
  // -> { slot, label }: the slot to post to and how to show it (slot first, the name it was reached by in brackets).
  // A slot name, or the session holding one ("/say SITE-CLI"), or (senders) a name that recently spoke with a slot.
  async function sayTarget(nm, { senders = false } = {}) {
    if (!nm) return { slot: nm, label: nm };
    let rows = [];
    if (api.slots) { try { rows = await withTimeout(api.slots(), lookupTimeoutMs); } catch { rows = []; } } // AS-5: a hung list is no list, never a hang
    const t = resolveSayTarget(nm, Array.isArray(rows) ? rows : [], senders ? SC.current.senders : null);
    if (!t) return { slot: nm, label: nm };
    return { slot: t.slot, label: t.via === 'slot' ? t.slot : addressLabel(t.slot, t.name) };
  }
  // ---- QUOXIDENTITY AS-5: a message target named by a session or agent (/say, /poke). One resolver: core/sessionResolve.js. ----
  /** This box's sessions, agents and held slots (no `claude agents` call: names only, never blocks). */
  function localFacts() {
    try { return gatherLocal({ ...(localSessions || {}), native: () => [] }); } catch { return { sessions: [], roster: [], held: {} }; }
  }
  /** The org slot list, bounded: -> { rows, rowsError }. */
  async function slotRowsBounded() {
    if (!api.slots) return { rows: [], rowsError: null };
    try { const rows = await withTimeout(api.slots(), lookupTimeoutMs); return { rows: Array.isArray(rows) ? rows : [], rowsError: null }; }
    catch (e) { return { rows: null, rowsError: e }; }
  }
  /**
   * <name> -> { kind: 'slot', slot } | { kind: 'refuse', message } | { kind: 'text' }. A slot, the session holding one, or a
   * name that recently spoke (resolveSayTarget) first, then this box's sessions and agents. HARD RULE: a named target that
   * cannot be resolved is refused; nothing here ever answers with another target (the last one included).
   */
  async function messageTarget(name, { explicit = true, strict = false, list = null } = {}) {
    const { rows, rowsError } = list || await slotRowsBounded();
    const hit = resolveSayTarget(name, rows || [], SC.current.senders);
    if (hit) return { kind: 'slot', slot: hit.slot, label: hit.via === 'slot' ? hit.slot : addressLabel(hit.slot, hit.name) };
    return resolveMessageTarget(name, { rows, rowsError, local: localFacts(), locate: !explicit && api.slotLocate ? (n) => api.slotLocate(n) : null, explicit, strict, timeoutMs: lookupTimeoutMs });
  }
  // ---- QUOXIDENTITY AS-5: /sessions peek|attach|kill <name>. The same words, resolver and verbs as `quox sessions`. ----
  /** peek: the header and the tail of its screen, inline. Read-only (capture-pane); never takes the terminal. */
  async function peekInline(name) {
    const over = localSessions || {};
    let native = [];
    try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
    const p = sessionPeekLines(name, {}, { ...over, native: () => native });
    p.lines.forEach((l, i) => say(whole(l), p.code !== 0 ? 'warn' : i === 0 ? 'accent' : 'plain'));
    return undefined;
  }
  /**
   * QUOXIDENTITY AS-20 (owner 2026-11-19): /progress-report, one line per session here (core/sessionsProgress.js).
   * Read only: tmux list-panes (and capture-pane with --detailed), claude agents, the org register, QuoxPlan reads.
   */
  async function progressReport(restArg) {
    const a = parseProgressArgs(restArg);
    if (a.error) return say(a.error, 'warn');
    const over = localSessions || {};
    let native = [];
    try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
    const o = { ...over, native: () => native };
    const deps = {
      hostname: () => (over.hostname ? over.hostname() : osHostname()),
      now: () => (over.now ? over.now() : new Date()),
      local: () => gatherLocal(o),
      lastActive: localSessions ? localSessions.lastActive : (list) => lastActiveFor(list),
      listRegister: api.liveSessions ? () => api.liveSessions() : null,
      planStream: api.planStream ? (id) => api.planStream(id) : null,
      stalls: ({ only } = {}) => gatherStalls({ quietMin: STALL_QUIET_DEFAULT, only }, o),
      // Owner 2026-11-20: a session with no task shows its slot's last message (one slot list read, then the newest
      // message of each existing slot, capped). Read only: the same reads as `quox slot read`, no holder, nothing marked.
      slots: api.slots ? () => api.slots() : null,
      slotMessages: api.slotMessages ? (name, limit) => api.slotMessages(name, limit) : null,
    };
    try {
      // Owner 2026-11-20 ("/progress-report is messy"): one block per session, wrapped to the note's width (the note
      // pads 2), the block indent and the two-space gaps kept (whole() would fold them; each line is made safe the
      // same way, its line breaks and tabs made spaces).
      const r = await progressReportLines({ ...a, width: Math.max(30, cols - 4) }, deps);
      // Owner 2026-11-20 ("the whole list printed twice: streamed part + full reply"): ONE note for the whole report,
      // never a note per line. Twenty revealing notes sat in the live region taller than the screen, so the clipped
      // "latest lines" part drew and then the full report printed to scrollback again. A note that tall never reveals
      // (registerFx), so it goes to scrollback once.
      say(r.lines.map((l) => safeForeignText(l).replace(/[^\S ]+/g, ' ')).join('\n'), r.code !== 0 ? 'warn' : 'plain');
    } catch (e) { say(`progress-report: ${e.status ? `HTTP ${e.status}: ` : ''}${e.message}`, 'warn'); }
    return undefined;
  }
  /**
   * AS-6 (live drive C6): "what is X doing" / "go into X" where X is a session, agent or held slot this box knows (the
   * one resolver) is answered here, never sent to the model: an offer of `/sessions peek X` (y runs it, read only) or
   * `/sessions attach X` (y runs it, and attach keeps its own checks and its own yes or no). A word that names nothing
   * here returns false and the line goes to the model with no sessions tip (a tip naming nothing misleads).
   */
  function sessionsIntentKnown(si) {
    if (!si || !si.name || !SAFE_NAME.test(si.name)) return false;
    try {
      const r = resolveSessionName(si.name, localFacts());
      if (r.kind === 'session' || r.kind === 'agent' || r.kind === 'ambiguous') return true;
      return sessionTarget(si.name, 'attach', localSessions || {}).kind === 'resting'; // off, its conversation saved here
    } catch { return false; }
  }
  /**
   * QUOXIDENTITY AS-21 (owner 2026-11-19): "remind me at 9 to <thing>" / "remind me in 30 minutes to <thing>" is answered
   * here as ONE offer of `/slot say <this window's slot> --at <time> "<thing>"`; y files it and the collector sends it
   * once at that time. No slot: say how to get one. Never sent to the model.
   */
  function offerRemindIntent(text) {
    const ri = remindIntent(text);
    if (!ri) return false;
    const mine = where.current.slot || null;
    if (!mine) { say('A reminder goes to your slot, and this window holds none. /slot <name> gives it one; then ask again.', 'warn'); return true; }
    const v = vetSuggestion(`/slot say ${mine} --at ${ri.at} "${ri.thing}"`);
    if (!v.ok) return false;
    R.current.suggestAsk = { line: v.line, at: Date.now() };
    ask(`Run ${v.line}?`, { action: v.line, reason: `sends "${ri.thing}" to your slot ${mine} at that time (the server keeps it; cancel with quox slot scheduled cancel <id>)` });
    return true;
  }
  /** AS-21: `/slot say <slot> --at <time> <text>` files a say for later (a say now is /say). */
  async function slotSayLater(rest) {
    const m = /^(\S+)\s+--at\s+(\S+)\s+([\s\S]+)$/.exec(String(rest || '').trim());
    if (!m) return say('Usage: /slot say <slot> --at <time> <text> (time: HH:MM, +30m, +2h or an ISO time). To send now, use /say.', 'warn');
    let text = m[3].trim();
    const q = /^"([\s\S]*)"$/.exec(text);
    if (q) text = q[1].trim();
    if (!text) return say('Nothing to send.', 'warn');
    const p = parseSendAt(m[2]);
    if (!p.ok) return say(p.error, 'warn');
    if (!api.slotSchedule) return say('Scheduling is not available in this mode.', 'warn');
    const r = await api.slotSchedule(m[1], text, p.iso, { from: myLabel(), fromSlot: where.current.slot || null });
    if (!r.ok) return say(`Not scheduled: ${r.message}`, 'warn');
    const sc = r.scheduled || {};
    return say(`Scheduled for ${formatSendAt(sc.send_at || p.iso)} (${sc.id || 'no id returned'}) into ${m[1]}. quox slot scheduled lists it.`, 'ok');
  }
  function offerSessionsIntent(text) {
    if (offerRemindIntent(text)) return true; // AS-21: "remind me at 9 to ..." is a scheduled slot message, offered here
    const si = sessionsIntent(text);
    if (si && (si.verb === 'connect' || (si.verb === 'peek' && si.direct))) return offerConnectOrPeek(si); // AS-13 (owner 2026-11-18)
    if (si && si.verb === 'restore') { // AS-18: "bring everyone back after the reboot": the plan first, /restore go starts
      const v = vetSuggestion('/restore');
      if (!v.ok) return false;
      R.current.suggestAsk = { line: v.line, at: Date.now() };
      ask(`Run ${v.line}?`, { action: v.line, reason: 'shows what was running before the last reboot and is off now; nothing starts until you say /restore go' });
      return true;
    }
    if (si && (si.verb === 'start' || si.verb === 'restart')) { // owner 2026-11-18: never handed to the model; the verb keeps its own gates and y/N
      const line = si.verb === 'start' ? `/sessions start ${si.name}${si.as ? ` --as ${si.as}` : ''}` : `/sessions restart ${si.name}`;
      if (!SAFE_NAME.test(si.name)) return false;
      const v = vetSuggestion(line);
      if (!v.ok) return false;
      R.current.suggestAsk = { line: v.line, at: Date.now() };
      ask(`Run ${v.line}?`, { action: v.line, reason: si.verb === 'start' ? `starts ${si.name} in the background on this machine${si.as ? `, attached as ${si.as}` : ''}; it asks once more before anything starts` : `stops ${si.name} and resumes the same conversation; it asks once more before anything stops` });
      return true;
    }
    if (!sessionsIntentKnown(si)) return false;
    if (si.verb === 'attach' && offerAgentSwitchFor('attach', si.name)) return true; // AS-6: an agent window offers restart-as-you, never a dead end
    const v = vetSuggestion(`/sessions ${si.verb} ${si.name}`);
    if (!v.ok) return false;
    R.current.suggestAsk = { line: v.line, at: Date.now() };
    ask(`Run ${v.line}?`, si.verb === 'peek'
      ? { action: v.line, reason: `${si.name} is a session here: this shows its screen, read only, and changes nothing` }
      : { action: v.line, reason: `${si.name} is a session here: going in hands this terminal over to it` });
    return true;
  }
  /**
   * QUOXIDENTITY AS-13 (owner 2026-11-18): "connect to VULCAN" / "connect to the vulcan session" / "open the wazuh one"
   * offer `/sessions connect NAME` (the live session the loose name means; y runs it, going in keeps its own yes or no).
   * "peek at vulcan" shows the screen at once (read only, nothing to say yes to). "connect to WAZUH or create one if it's
   * not already running" (orStart): a live match offers connect; otherwise ONE offer of `/sessions start NAME`, --as the
   * agent of that name in the roster, whose own y/N follows and which offers to go in once it is up. A name that is
   * nothing here (and no orStart) returns false: the line goes to the model as before.
   */
  function offerConnectOrPeek(si) {
    if (!SAFE_NAME.test(si.name)) return false;
    let lr;
    try { lr = resolveLooseSession(si.name, localFacts()); } catch { lr = { kind: 'none' }; }
    const resting = () => { try { return sessionTarget(si.name, 'connect', localSessions || {}).kind === 'resting'; } catch { return false; } };
    if (si.verb === 'peek') {
      if (lr.kind !== 'session' && lr.kind !== 'ambiguous') return false;
      say(`/sessions peek ${si.name}`, 'dim');
      peekInline(si.name); // read only (capture-pane); ambiguous names say which ones
      return true;
    }
    const offer = (line, reason) => {
      const v = vetSuggestion(line);
      if (!v.ok) return false;
      R.current.suggestAsk = { line: v.line, at: Date.now() };
      ask(`Run ${v.line}?`, { action: v.line, reason });
      return true;
    };
    if (lr.kind === 'session' && SAFE_NAME.test(lr.session)) return offer(`/sessions connect ${lr.session}`, `${lr.session} is running here: going in hands this terminal over to it; it asks once more first`);
    if (lr.kind === 'ambiguous') return offer(`/sessions connect ${si.name}`, `${si.name} matches more than one session here: it says which and asks`);
    if (si.orStart) {
      const as = lr.kind === 'agent' && lr.agent && /^[a-z0-9_-]{1,40}$/.test(lr.agent) ? lr.agent : null;
      return offer(`/sessions start ${si.name}${as ? ` --as ${as}` : ''}`, `nothing called ${si.name} is running here: this starts it in the background${as ? `, attached as ${as}` : ''}, asks once more first, and offers to go in once it is up`);
    }
    // SDK-TEAM regression 2026-11-19: 'connect to GitHub' is an ACCOUNT; an agent or off-session match is answered here only
    // when the words name a session ('the github session', 'the wazuh one'), else the line goes to the model.
    if ((lr.kind === 'agent' || resting()) && si.saidSession) return offer(`/sessions connect ${si.name}`, `${si.name} is off: it asks before starting it and going in`);
    return false;
  }
  /**
   * The /sessions listing lines, un-numbered (each actionable row carries its pick). Throws what the index threw
   * (an unreachable index falls back to this host's own view and says so once).
   */
  async function sessionsListing(flags) {
    const savedList = (localSessions && localSessions.savedList) || savedConversations;
    // AS-5 (owner): the same busy/idle/waiting as `quox sessions` (claude agents --json), read alongside the index.
    const nativeRead = (localSessions && localSessions.native) || (typeof savedList === 'function' ? () => readNativeAsync() : null);
    // AS-6: an index that cannot be reached (timeout, gateway down) is not the end of the list: this host's own
    // view and the Off group are local. Any other error (auth, a 4xx) stays an error.
    const [got, native] = await Promise.all([api.sessionsIndex().then((v) => ({ v }), (e) => ({ e })), nativeRead ? Promise.resolve().then(nativeRead).catch(() => []) : Promise.resolve([])]);
    // AS-22: the injected host (as the heartbeat and rally read it), so whether a tmux row is here is the same host everywhere.
    let host = null; try { host = localSessions && localSessions.hostname ? localSessions.hostname() : osHostname(); } catch { host = osHostname(); }
    if (got.e && !isUnreachable(got.e)) throw got.e;
    let raw = got.v;
    if (got.e) {
      const L = gatherLocal({ ...(localSessions || {}), native: () => native });
      raw = localIndex(L, { localHost: host });
      say(whole(`${LOCAL_ONLY_LINE}: ${NOT_READ_NOTE} (${got.e.message})`), 'warn');
    } else {
      // AS-6: this host's own sessions the index does not show (a login in another org). Best effort: the index alone.
      try { raw = mergeLocalRows(raw, gatherLocal({ ...(localSessions || {}), native: () => native }), host); } catch { /* the index alone */ }
    }
    // AS-13: when each session here last did real work. Tests inject localSessions.lastActive (none: not read).
    const lastRead = localSessions ? localSessions.lastActive : (typeof savedList === 'function' ? (list) => lastActiveFor(list) : null);
    const idx = annotateLastActive(applyNative(raw, native, host), lastRead, { native, localHost: host });
    let off = [];
    let offAll = []; let offNow = Date.now();
    if (typeof savedList === 'function') { // AS-5: conversations that are off but resumable, in plain /sessions too
      try {
        const live = new Set(localFacts().sessions.map(x => String(x.name).toLowerCase()));
        for (const k of nativeLive(native)) live.add(k); // running outside a quox tmux session is not off
        const got = await savedList();
        const now = localSessions && localSessions.now ? localSessions.now().getTime() : Date.now();
        offNow = now;
        offAll = restingRows(got && got.rows, { live });
        off = restingLines(got && got.rows, { now, live, cmd: '/sessions attach', allCmd: '/sessions all', ...(flags.has('all') ? {} : { limit: OFF_MAX, days: OFF_DAYS }) });
      } catch { off = []; offAll = []; /* best effort: the list stands */ }
    }
    // AS-20 (owner): plain /sessions is one short line a row; off sessions are one line. `detailed`, `all` and `refs`
    // keep the wide rows. AS-22 (owner 2026-11-20): glyph, type word, name, last active, newest first; the number is
    // the row's place in the list shown (a hidden row has none). `/sessions streams|crew|agents|adhoc` shows only those
    // types (with `all`: every conversation of them). The attach picker ('pick') lists the off rows too.
    const explicit = sessionsTypeWords(flags);
    const types = viewTypes(explicit, { all: flags.has('all') });
    const typeCtx = types || explicit ? await loadTypeContext({
      streamIds: typeof api.planStreamIds === 'function' ? () => api.planStreamIds() : null,
      register: typeof api.liveSessions === 'function' ? () => api.liveSessions() : null,
      overrides: localSessions ? localSessions.typeOverrides : () => readTypeOverrides(),
    }) : null;
    if (!flags.has('refs') && !flags.has('detailed') && (!flags.has('all') || explicit)) {
      const shift = Date.now() - offNow; // off rows are timed by the local clock; the live rows by this one
      const offRows = offAll.filter((c) => c.lastActive >= offNow - OFF_DAYS * 86400000).slice(0, OFF_MAX).map((c) => ({ name: c.name, lastActive: c.lastActive + shift }));
      const o = { now: Date.now(), localHost: host, names: loadNames(namesPath), surface: 'quoxon', width: cols - 2, all: flags.has('all') };
      if (flags.has('pick')) return compactSessionLines(idx, { ...o, offRows, typeCtx });
      return compactSessionLines(idx, { ...o, offCount: offAll.length, types, typeCtx });
    }
    // AS-22: the wide rows are filtered by typed type words only (they have no type column).
    return humanSessionLines(explicit ? filterIndexByTypes(idx, explicit, typeCtx) : idx, { localHost: host, names: loadNames(namesPath), all: flags.has('all'), refs: flags.has('refs'), extra: off, typed: !!explicit });
  }
  /**
   * AS-5 (pick by number): bare `/sessions attach`: the numbered rows it can go into (live here, or off), then
   * "Which one?". The next line (a number, a name, or Enter to cancel) answers it; a /command leaves it.
   */
  async function pickToAttach() {
    if (!api.sessionsIndex) return say('Usage: /sessions attach <number or name>  (a session, an agent or a slot name: vulcan, forge, VULCAN)', 'warn');
    let raw;
    try { raw = await sessionsListing(new Set(['pick'])); } catch (e) { dispatch({ type: 'error', text: `sessions: ${e.status ? `HTTP ${e.status}: ` : ''}${e.message}` }); return undefined; }
    const { lines, targets } = attachPicker(raw); // AS-22: the picker numbers its own rows from 1, as it shows them
    if (!targets.length) return say('Nothing to go into: no session is running here and no conversation is saved. /sessions all shows everything.', 'dim');
    R.current.sessionsPick = { targets, at: Date.now(), picker: true, flags: new Set(['pick']) };
    say(`Ⓠ QUOX │ sessions attach │ ${targets.length} to pick from`, 'accent');
    for (const l of lines) say(l.row ? rowLine(l.text) : whole(l.text), l.tone);
    R.current.sessionsPickAsk = { verb: 'attach', at: Date.now() };
    return say(WHICH_ONE, 'accent'); // a line, not an ask card: the next line typed is the answer (onEnter)
  }
  /** The answer to "Which one?": a number from that list, a name, or nothing (Enter) to cancel. */
  function sessionsPickAnswer(pa, text) {
    if (!String(text || '').trim()) return say('Nothing done.', 'dim');
    echoCmd(text);
    return sessionsVerb({ verb: pa.verb, name: String(text).trim() });
  }
  /** Entry: refuse what cannot happen here, then ask yes or no (attach and kill are never run without one). */
  /**
   * AS-5 (pick by number). AS-22 (owner 2026-11-20): the list is newest last active first, so it reorders as sessions
   * work; a number is the row THIS window showed (its name, kept with the list), never row n of a fresh re-sort. It
   * says `n = NAME` first; the verb then runs on that name, with its own yes or no for attach and kill.
   */
  async function sessionsVerbByNumber(verb, n) {
    const pk = R.current.sessionsPick;
    const cmd = `/sessions ${verb}`;
    if (!pk) return say(`No numbered list in this window yet: /sessions shows one. ${literalHint(cmd, n)}`, 'warn');
    const shown = pickTarget(pk.targets, n, { cmd });
    if (!shown.ok) return say(shown.line, 'warn'); // only a number this window showed
    say(pickedLine(n, shown.name), 'dim');
    return sessionsVerb({ verb, name: shown.name }, { resolved: true });
  }
  function sessionsVerb({ verb: verb0, name: typed, extra = [] }, { fromCarry = false, resolved = false } = {}) {
    const loose = verb0 === 'connect'; // AS-13 (owner 2026-11-18): connect is going in (the old attach), with a loose name
    const verb = loose ? 'attach' : verb0;
    if (verb === 'start') return sessionsStartAsk(typed, extra); // owner order 2026-11-17: start it for me
    if (verb === 'restart') return sessionsRestartAsk(typed); // owner order 2026-11-17: restart it for me
    if (!typed && verb === 'attach' && !fromCarry) return pickToAttach(); // AS-5: no name: pick one from a numbered list
    if (!typed) return say(`Usage: /sessions ${verb} <name>  (a session, an agent or a slot name: vulcan, forge, VULCAN)`, 'warn');
    // AS-5 (pick by number): a number is a row of the list shown in THIS window, re-resolved fresh; =3 is the name 3.
    const p = resolved || fromCarry ? { kind: 'name', name: typed } : parsePickArg(typed);
    if (p.kind === 'number') return sessionsVerbByNumber(verb, p.n);
    const name0 = p.kind === 'name' ? p.name : typed;
    if (!SAFE_NAME.test(name0)) return say(unsafeNameLine(name0), 'warn'); // VULCAN: nothing tmux reads as target syntax reaches tmux
    const name = loose ? looseSessionName(name0, localSessions || {}) : name0; // AS-13: connect WAZUH -> WAZUH-AUDIT
    if (!SAFE_NAME.test(name)) return say(unsafeNameLine(name), 'warn');
    if (verb === 'peek') return peekInline(name);
    if (verb === 'attach' && isWebPty(env)) { // the browser terminal has no terminal to hand over: show it instead
      say('This browser terminal cannot go into a session (there is no terminal here to hand over), so here is a peek instead.', 'warn');
      return peekInline(name);
    }
    if (!fromCarry && offerAgentSwitchFor(verb, name)) return undefined; // AS-6: restart as the person, who is then asked again
    const no = sessionActRefusal({ agentLogin: WHO.current.agentLogin, verb, name }); // VULCAN run-request rule: a person decides
    if (no) return say(no, 'warn');
    const over = localSessions || {};
    const t = sessionTarget(name, verb === 'kill' ? 'stop' : loose ? 'connect' : 'attach', over);
    if (t.kind === 'miss') { for (const l of t.lines) say(l, 'warn'); return undefined; }
    if (t.kind === 'session' && !SAFE_NAME.test(t.s.name)) return say(unsafeNameLine(t.s.name), 'warn');
    if (verb === 'kill') {
      if (t.kind === 'agent') return say(`${t.label} is not running. Nothing to stop.`, 'dim');
      if (t.kind === 'resting') return say(`${t.label} is off. Nothing to stop.`, 'dim');
      R.current.sessionsAsk = { verb, name, session: t.s.name, agent: t.agent, via: t.via || 'session', at: Date.now() };
      return say(askText(`Stop ${t.s.name}? Its conversation and address are kept.`, { keys: 'y stop · n keep it', action: `stop ${t.s.name}` }), 'ask');
    }
    const back = attachPlan(t.s || { name }, env, { exitCmd: sessionExitHere(), tmuxVersion: tmuxVersionHere() }).back;
    if (t.kind === 'agent' || t.kind === 'resting') { // AS-5: a saved conversation is resumed; an agent with none starts a new one
      if (t.kind === 'resting' && !SAFE_NAME.test(t.name)) return say(unsafeNameLine(t.name), 'warn');
      const nowMs = over.now ? over.now().getTime() : Date.now();
      R.current.sessionsAsk = { verb, name, start: true, label: t.label, agent: t.agent || null, startName: t.kind === 'resting' ? t.name : null, via: t.kind === 'agent' ? 'agent' : 'session', conversationId: (t.saved && t.saved.sessionId) || null, at: Date.now() };
      return say(askText(startAsk(t, nowMs), t.saved
        ? { keys: 'y resume · n no', action: `resume ${t.label} and go into it`, reason: back }
        : { keys: 'y start · n no', action: `start ${t.label} and go into it`, reason: back }), 'ask');
    }
    R.current.sessionsAsk = { verb, name, session: t.s.name, via: t.via || 'session', at: Date.now() };
    return say(askText(`Go into ${t.s.name}?`, { keys: 'y go in · n stay', action: `go into ${t.s.name}`, reason: back }), 'ask');
  }
  /**
   * AS-6 (owner live test 2026-11-13): an agent window asked to attach or kill, with a human profile signed in here,
   * makes ONE offer: restart as you, then the act. y goes through the same switch as the startup Restart as you
   * (switchTo), carrying the act; the window that comes up as the person runs it with its own checks and its own
   * yes or no. The agent never acts. No human profile: false, and the caller says today's refusal.
   */
  function offerAgentSwitchFor(verb, name) {
    const { profile: me, agentLogin: isAgent } = WHO.current;
    if (!isAgent || !sessionsCarry(verb, name)) return false;
    const human = humanProfiles.find(x => x !== me && okProfileName(x));
    if (!human) return false;
    R.current.profileAsk = { name: human, at: Date.now(), then: { verb, name } };
    say(askText(sessionsSwitchQuestion(human, verb, name), { action: `restart this window as '${human}' (same directory), then ${verb === 'kill' ? 'stop' : 'go into'} ${name} (it asks first)` }), 'ask');
    return true;
  }
  /**
   * AS-28: `tmux -V` here, only inside tmux (it picks popup or switch-client). Injected through localSessions.tmuxVersion
   * in tests; with localSessions injected and none given, unknown (the popup is tried, a fast failure falls back).
   */
  function tmuxVersionHere() {
    if (!(env && env.TMUX)) return null;
    if (localSessions) { try { return (localSessions.tmuxVersion && localSessions.tmuxVersion()) || null; } catch { return null; } }
    return readTmuxVersion(spawnSync);
  }
  /** AS-6: which `/session exit` form works here (false when none). Injected through localSessions.sessionExit in tests. */
  function sessionExitHere() {
    if (localSessions) { try { return (localSessions.sessionExit && localSessions.sessionExit()) || false; } catch { return false; } }
    try { return sessionExitCommand() || false; } catch { return false; }
  }
  /**
   * AS-6 (evidence): the one witnessed envelope for this act, bounded and never throwing (core/sessionWitness.js).
   * Tests inject localSessions.witness; with localSessions injected and no witness, nothing is sent.
   */
  async function witnessSession(info) {
    const w = localSessions ? localSessions.witness : (typeof api.witnessSession === 'function' ? (x) => api.witnessSession(x) : null);
    if (typeof w !== 'function') return;
    let host = null; try { host = localSessions && localSessions.hostname ? localSessions.hostname() : osHostname(); } catch { host = null; }
    try { await w({ host, ...info }); } catch { /* best effort: a witness never stops the act */ }
  }
  /**
   * Owner order 2026-11-17 21:36Z ("fire up the tmux session for HERALD, not tell me to run commands"): `/sessions start
   * NAME [--as AGENT] [--slot SLOT]`. A person's act: an agent window, or one whose login kind is unknown, is refused
   * before any ask or tmux call (fails closed, unlike the attach refusal). Then one y/N; sessionsAct does the start.
   */
  function sessionsStartAsk(typed, extra) {
    if (!typed) return say('Usage: /sessions start <NAME> [--as <agent>] [--slot <slot>]  (example: /sessions start HERALD --as xtwitter)', 'warn');
    if (WHO.current.agentLogin !== false) return say(`Not done: this window is signed in as an agent (or its login could not be told apart from one), and only a person can start ${typed}. Switch to your own login (/profile).`, 'warn');
    const p = parseStartArgs(typed, extra);
    if (p.refusal) return say(p.refusal, 'warn');
    R.current.sessionsAsk = { verb: 'start', name: p.name, as: p.as, slot: p.slot, at: Date.now() };
    return say(askText(startAskText(p), { keys: 'y start · n no', action: `start ${p.name} in the background` }), 'ask');
  }
  /** Owner order 2026-11-17 ("restart Z" for me): `/sessions restart NAME`. Same gates as start: a person only (fails closed), one y/N. */
  function sessionsRestartAsk(typed) {
    if (!typed) return say('Usage: /sessions restart <NAME>  (example: /sessions restart HERALD)', 'warn');
    if (WHO.current.agentLogin !== false) return say(`Not done: this window is signed in as an agent (or its login could not be told apart from one), and only a person can restart ${typed}. Switch to your own login (/profile).`, 'warn');
    if (!SAFE_NAME.test(typed)) return say(unsafeNameLine(typed), 'warn');
    const p = restartAskOf(typed, localSessions || {});
    if (!p.ok) return say(String(p.line).replace(/\bquox sessions /g, '/sessions '), 'warn');
    R.current.sessionsAsk = { verb: 'restart', name: typed, at: Date.now() };
    return say(askText(p.question, { keys: 'y restart · n keep it', action: `restart ${typed}` }), 'ask');
  }
  /** After the y (VULCAN AS-5 review: no PIN for a local tmux act; the agent-login refusal and the yes are the gates). */
  async function sessionsAct(a) {
    if (R.current.closed) return undefined;
    const over = localSessions || {};
    if (a.verb === 'rally') return rallyAct(a); // AS-19
    if (a.verb === 'start' || a.verb === 'restart') {
      if (WHO.current.agentLogin !== false) return say(`Not done: only a person can ${a.verb} ${a.name}.`, 'warn'); // the login may have changed since the ask
      say(`${a.verb === 'restart' ? 'Restarting' : 'Starting'} ${a.name}…`, 'dim');
      const out = a.verb === 'restart' ? await restartUpLines(a.name, over) : await startUpLines({ name: a.name, as: a.as, slot: a.slot }, over);
      out.lines.forEach((l, i) => say(whole(l), out.code !== 0 ? 'warn' : i === 0 ? 'ok' : 'plain'));
      bump(n => n + 1);
      if (out.code !== 0 || !out.upLine) return undefined;
      if (api.slotSay) Promise.resolve(api.slotSay('hitl', out.upLine, { roomSession: roomMe(), fast: true })).catch(() => {}); // QUOXON: the owner hears it in hitl too
      R.current.sessionsAsk = { verb: 'attach', name: a.name, session: a.name, via: 'session', at: Date.now() };
      return say(askText(`Go into ${a.name} now?`, { keys: 'y go in · n stay', action: `go into ${a.name}` }), 'ask');
    }
    if (a.verb === 'kill') {
      const out = killLines({ name: a.session, agent: a.agent || null }, over);
      out.lines.forEach((l, i) => say(whole(l), out.code !== 0 ? 'warn' : i === 0 ? 'ok' : 'dim'));
      if (out.code === 0) await witnessSession({ act: 'stop', name: a.session, program: sessionProgramOf(a.session), targetKind: a.via || 'session' });
      bump(n => n + 1);
      return undefined;
    }
    let sessionName = a.session;
    let resumed = false;
    let resumedId = null;
    if (a.start) {
      const st = await startLines(a.agent || a.startName, over);
      if (st.code !== 0) { for (const l of st.lines) say(whole(l), 'warn'); return undefined; }
      resumed = !!(st.started && st.started.act === 'resume');
      resumedId = resumed ? (st.started.conversationId || a.conversationId || null) : null;
      say(whole(st.lines[0] || `started ${a.label}`), 'dim');
    }
    const t = sessionTarget(sessionName || a.agent || a.startName, 'attach', over);
    if (t.kind !== 'session') { for (const l of (t.lines || [`${a.label || a.name} is not running here.`])) say(l, 'warn'); return undefined; }
    sessionName = t.s.name;
    if (!SAFE_NAME.test(sessionName)) return say(unsafeNameLine(sessionName), 'warn');
    if (R.current.bang) return say('A command is still running. Ctrl+C stops it, then attach again.', 'warn');
    const exitCmd = sessionExitHere();
    const plan = attachPlan(t.s, env, { exitCmd, tmuxVersion: tmuxVersionHere() });
    if (!plan.ok) return say(plan.line, 'warn');
    // AS-6 (evidence): witnessed (bounded) BEFORE the terminal is handed over.
    await witnessSession({ act: resumed ? 'resume' : 'attach', name: sessionName, program: sessionProgramOf(sessionName), targetKind: a.via || 'session', conversationId: resumedId });
    if (R.current.closed) return undefined;
    const footSpawn = over.spawnSync || spawnSync;
    // AS-6: the way back stays on screen. AS-28: Ctrl-b L only after a switch-client; the popup returns on Ctrl-b d.
    applyFooter(footSpawn, plan.target, { inTmux: plan.mode === 'switch', exitCmd });
    if (plan.notice) say(plan.notice, 'warn'); // AS-28: old tmux: the right key, in one plain line, before the switch
    say(`Ⓠ QUOX │ attach ${sessionName} │ ${plan.back}`, 'accent'); // the way back, BEFORE the terminal goes
    if (plan.shared) say(`${sessionName} is also open in another terminal; its window may shrink to fit both while you are in.`, 'dim');
    const hold = { attach: sessionName }; R.current.bang = hold;
    setTimeout(() => {
      if (R.current.bang === hold) R.current.bang = null;
      if (R.current.closed || R.current.exiting) return;
      const hand = (p) => handOverRun({ file: p.file, args: p.args, env, cwd: process.cwd(), stdout, setRawMode: isRawModeSupported ? setRawMode : null, spawn: runSpawn, resume: mouseResume() });
      let r = hand(plan);
      if (r.error === SHELL_REFUSED) { say('This terminal cannot be handed over, so here is a peek instead.', 'warn'); peekInline(sessionName); return; }
      let mode = plan.mode;
      if (plan.mode === 'popup' && plan.fallback && popupFailed({ status: r.code, error: r.error }, r.ms)) { // handOverRun says code, not status // AS-28: the popup never showed: switch-client, key said first
        applyFooter(footSpawn, plan.target, { inTmux: true, exitCmd });
        say(plan.fallback.notice, 'warn');
        say(`Ⓠ QUOX │ attach ${sessionName} │ ${plan.fallback.back}`, 'accent');
        r = hand(plan.fallback);
        mode = 'switch';
      }
      // switch-client returns at once while the person is in the other session: never claim they are back.
      if (r.error) say(`Could not go into ${sessionName}: ${r.error}`, 'warn');
      else say(mode === 'switch' ? `Went into ${sessionName}. Ctrl-b L returns here.` : `Back in Quoxon from ${sessionName}.`, 'dim');
      bump(n => n + 1);
    }, runHandOverDelayMs);
    return undefined;
  }
  /** A dropped slot stream: a server restart (connection cut) is routine and says so calmly; anything else keeps the error. */
  function streamPausedNote(where, err) {
    if (/terminated|ECONNRESET|ECONNREFUSED|socket hang up|fetch failed|other side closed|502|503/i.test(String(err || ''))) { R.current.restartSeenAt = Date.now(); return say(`${where}: Quox server restarting, reconnecting (nothing is lost).`, 'dim'); }
    return say(`${where}: live messages paused (${err}); retrying.`, 'warn');
  }
  /** QUOXON-REPLY (owner 2026-10-15: "click the sender to reply"; no mouse tracking, so /r): who last messaged me. */
  function rememberSender(m) {
    const who = m?.from_slot || String(m?.from || '').replace(/\s*\(.*\)\s*$/, '').trim();
    if (!who) return;
    R.current.lastSender = who;
    if (m?.from_slot && !R.current.replyHinted) { // no hint for a sender with no reply address: it would contradict "(no reply address)"
      R.current.replyHinted = true;
      say(`Tab (empty prompt) or /r <text> replies to ${who}`, 'dim');
    }
  }
  /** /slots, /slot list: every slot, who holds it and how recently, one line each (held first). */
  async function listSlots(all = false) {
    if (!api.slots) return say('Slots are not available in this mode.', 'warn');
    let rows; try { rows = await api.slots(); } catch (e) { return say(`Couldn't list slots: ${e?.message || 'failed'}`, 'warn'); }
    const list = (Array.isArray(rows) ? rows : []).filter(r => r?.name);
    if (!list.length) return say('No slots yet. /slot <name> gives this session one.');
    const held = list.filter(r => r.holder_session && r.state !== 'free'), free = list.filter(r => !(r.holder_session && r.state !== 'free'));
    const lines = [...slotsTable(list, { mine: where.current.slot, cols: Math.max(20, cols - 2), all }), `${held.length} held, ${free.length} free${where.current.slot ? ' · * this window' : ''}. /say <slot or session> <text> reaches a held one.`];
    for (const n of new Set(list.map(r => r.human_presence?.away && r.human_presence.notice).filter(Boolean))) lines.push(`⏸ ${n}`); // PRESENCE
    return say(lines.join('\n'));
  }
  // ---- SLOT-OUTBOX: a send that failed because QuoxCORE did not answer is kept on disk and sent when it answers (slotOutbox.js) ----
  const OB = React.useRef(null);
  OB.current ??= slotOutbox(outboxPath);
  const obProbe = React.useRef({ timer: null, i: 0 });
  // Put text back in the prompt, in front of anything typed since (same shape as a failed steer).
  const restoreDraft = (d) => { if (!d) return; const cur = B.current.text; edit({ type: 'set', text: cur ? `${d}\n${cur}` : d }); };
  React.useEffect(() => { // a send the last restart cut: back in the composer, said once (unsentSend.js)
    const t = takeUnsent(unsentPath, { profile, conversationId: resumeConversation || (typeof resume === 'string' && resume) || null }); // /restart reopens with --resume <id>
    if (t) { restoreDraft(t); say(UNSENT_RESTORED_LINE, 'warn'); }
  }, []);
  const noteAnswering = () => { // one "answering again" line, whichever probe saw it first
    const t = Date.now(); if (t - (R.current.answeringAt || 0) < 5000) return;
    R.current.answeringAt = t; say('✔ QuoxCORE is answering again', 'accent');
  };
  async function flushOutbox({ explicit = false } = {}) {
    if (!api.slotSay) return { sent: [], failed: [], pending: 0 };
    const r = await OB.current.flush(async (it) => {
      const res = await api.slotSay(it.slot, it.text, { from: myLabel(), fast: true, fromSlot: where.current.slot || null });
      if (res.ok) return { ok: true };
      return { ok: false, retryable: isConnectivityFailure(res), error: res.message };
    }, { profile, includeUnsure: explicit });
    if (R.current.closed) return r;
    for (const it of r.sent) say(sentLine(it.slot), 'ok');
    for (const it of r.failed) say(`Queued message to ${it.slot} was refused (${it.error}); it stays in /outbox (drop it with /outbox drop N).`, 'warn');
    if (r.pending > 0 && !r.busy) armOutboxProbe();
    return r;
  }
  function armOutboxProbe() {
    const P = obProbe.current;
    if (P.timer || R.current.closed) return;
    const delays = healthRecheckDelays?.length ? healthRecheckDelays : [5000];
    P.timer = setTimeout(async () => {
      P.timer = null;
      if (R.current.closed) return;
      let hl = null; try { hl = await (healthRecheck ? healthRecheck() : api.health?.(5000)); } catch { hl = null; }
      if (R.current.closed) return;
      if (hl?.ok) { P.i = 0; noteAnswering(); flushOutbox(); return; }
      P.i = Math.min(P.i + 1, delays.length - 1);
      armOutboxProbe();
    }, delays[Math.min(P.i, delays.length - 1)]);
  }
  React.useEffect(() => {
    if (blocked || demoLabel || !api.slotSay) return undefined;
    const open = OB.current.list({ profile });
    const queued = open.filter(i => i.status === 'queued').length, unsure = open.filter(i => i.status === 'unsure').length;
    if (queued) { say(`⏸ ${queued} message${queued === 1 ? '' : 's'} queued from earlier: sending when QuoxCORE answers · /outbox`, 'warn'); flushOutbox(); }
    if (unsure) say(`⏸ ${unsure} earlier message${unsure === 1 ? '' : 's'} may or may not have been delivered (the window closed mid-send). /outbox lists them; /outbox send retries.`, 'warn');
    return () => { clearTimeout(obProbe.current.timer); obProbe.current.timer = null; };
  }, []);
  async function sendToSlot(slot, text, { draft = `/say ${slot} ${text}`, label = null } = {}) {
    const target = await sayTarget(slot, { senders: true });
    if (label) target.label = label; // AS-5: reached by a session or agent name on this box: shown slot-first, the name in brackets
    slot = target.slot;
    if (!api.slotSay) return say('Slots are not available in this mode.', 'warn');
    if (SC.current.rooms.has(slot)) return postRoom(slot, text); // a joined room posts as a member
    const r = await api.slotSay(slot, text, { from: myLabel(), fast: true, fromSlot: where.current.slot || null });
    if (!r.ok && isConnectivityFailure(r) && !demoLabel) { // QuoxCORE did not answer: keep the message, never lose it
      const q = OB.current.enqueue({ slot, text, profile });
      if (q.ok) { obProbe.current.i = 0; say(queuedLine(slot, q.count), 'warn'); armOutboxProbe(); return undefined; }
      say(q.full ? fullLine() : `slot ${slot}: ${r.message}. Could not save it to the outbox either; your text is back in the prompt.`, 'warn');
      restoreDraft(draft); return undefined;
    }
    if (!r.ok) restoreDraft(draft); // a refusal (4xx, no such slot): show it and keep the text for editing
    if (!r.ok && r.status === 404 && api.slots) { let rows = []; try { rows = await api.slots(); } catch { /* the list is a hint only */ } return say(sayMissText(slot, rows), 'warn'); }
    if (!r.ok && r.ambiguous) return say(r.message, 'warn');
    if (!r.ok) return say(`slot ${slot}: ${r.message}`, 'warn');
    R.current.lastSay = { slot, at: Date.now() }; // SAY-LAST-TARGET
    if (r.viaOrgId) say(`${slot} lives in ${r.viaOrgName || 'another of your orgs'}; sent there.`, 'dim');
    const ln = slotLine({ from: slot, text, created_at: r.message?.created_at || new Date().toISOString() });
    dispatch({ type: 'slotmsg', line: { ...ln, glyph: '→', who: target.label || slot, file: null, out: true, delivered: true } });
    announceDelivery(slot, r);
    watchReplies(slot, r.message);
    if (r.humanPresence?.away && r.humanPresence.notice) say(`⏸ ${r.humanPresence.notice}`, 'warn'); // PRESENCE
    if (r.roomPending) say(`${slot} is new: listening windows have it; its chat room copy is queued, delivering when the room is ready.`, 'dim');
    return undefined;
  }
  // ---- QUOXON-ROOMS: a slot as a group room. Joining subscribes (no hold); `#room text` posts; rooms list with unread. ----
  const roomMe = () => slotSession();
  /*
   * quoxai/quox#1819 slice 2: /orchestrator. The SAME tick and executor as `quox sessions watch` (core/sessionsWatch.js
   * watchOnce), on an interval in this window, as the signed-in person: limit and quiet stalls alert into hitl once per
   * episode, as a room post by this window; --nudge pages idle sessions with the /page call. An agent window may watch
   * but never nudge. Off clears the interval. Episodes live in memory and in ~/.quox/sessions-watch.json.
   */
  const ORC = React.useRef(null); ORC.current ??= { on: false, timer: null, names: [], nudge: false, state: null, busy: false, count: 0, first: false, last: null };
  React.useEffect(() => () => { clearInterval(ORC.current.timer); ORC.current.timer = null; ORC.current.on = false; }, []);
  async function orchestratorTick() {
    const o = ORC.current;
    if (!o.on || o.busy) return;
    o.busy = true;
    try {
      const over = localSessions || {};
      let native = [];
      try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
      const me = roomMe();
      const r = await watchOnce({ names: o.names, alert: 'hitl', nudge: o.nudge, agent: WHO.current.agentLogin !== false, me, label: myLabel() || me }, {
        ...over, native: () => native, prev: o.state, statePath: watchStatePath, api,
        held: () => localFacts().held, rows: async () => (await slotRowsBounded()).rows,
        say: (l, tone) => say(whole(String(l)), tone || 'plain'),
      });
      if (!ORC.current.on) return; // turned off while this tick ran
      if (r.refused) { say(r.refused, 'warn'); return; }
      if (r.error) { say(`orchestrator: ${r.error}`, 'warn'); return; }
      o.state = r.next; o.count = o.names.length || r.stalls.checked; o.last = r.summary;
      for (const a of r.sent) if (a.kind === 'alert') say(`⚠ ${a.text}`, 'warn');
      if (o.first || r.tick.actions.length || r.tick.skipped.length) say(whole(r.summary), 'dim');
      o.first = false;
      bump(n => n + 1);
    } finally { o.busy = false; }
  }
  function orchestratorCmd(restArg) {
    const p = parseOrchestratorArgs(restArg);
    const o = ORC.current;
    if (p.kind === 'usage') return say(p.message, 'warn');
    if (p.kind === 'status') {
      if (!o.on) return say('The orchestrator is off. /orchestrator on [names...] [--nudge] checks this machine\'s sessions every few minutes and alerts hitl once when one stalls.', 'plain');
      return say(`The orchestrator is on: watching ${o.count || o.names.length || 'all'}${o.names.length ? ` (${o.names.join(', ')})` : ''}${o.nudge ? ', nudging idle ones' : ''}.${o.last ? ` Last: ${o.last.replace(/^Ⓠ QUOX │ sessions watch │ /, '')}` : ''}`, 'plain');
    }
    if (p.kind === 'off') {
      clearInterval(o.timer); o.timer = null;
      const was = o.on; o.on = false; o.count = 0; bump(n => n + 1);
      return say(was ? 'The orchestrator is off now. Nothing more is checked from this window.' : 'The orchestrator was not on.', 'plain');
    }
    const { names, nudge } = p;
    const no = watchRefusal({ agent: WHO.current.agentLogin !== false, nudge });
    if (no) return say(no, 'warn');
    if (!api.slotSay) return say('Slots are not available in this mode, so the orchestrator has nowhere to alert.', 'warn');
    clearInterval(o.timer);
    Object.assign(o, { on: true, names, nudge, count: names.length, first: true, last: null });
    o.timer = setInterval(() => { orchestratorTick().catch(() => {}); }, Math.max(10, Number(orchestratorEveryMs) || WATCH_EVERY_DEFAULT * 1000));
    say(`The orchestrator is on: ${names.length ? names.join(', ') : 'every quox session here'}, checked every ${Math.round((Number(orchestratorEveryMs) || 0) / 1000) >= 60 ? `${Math.round(orchestratorEveryMs / 60000)} min` : `${Math.max(1, Math.round(orchestratorEveryMs / 1000))} s`}; stalls alert hitl once${nudge ? '; idle sessions get one page' : ''}. /orchestrator off stops it.`, 'ok');
    bump(n => n + 1);
    return orchestratorTick();
  }
  /*
   * QUOXIDENTITY AS-19 (owner OK 2026-11-18, "wake everyone"): /rally [--idle [MIN]] [message]. The same plan, record and
   * page call as `quox sessions rally` (core/sessionsRally.js; the page is /orchestrator --nudge's createWatchExecutor).
   * A person only, failing closed (refused before any tmux read); one y/N listing who is nudged (sessionsAsk verb
   * 'rally'); at most one rally per 10 minutes per host. Never types into a session.
   */
  const rallyHost = () => { try { return localSessions && localSessions.hostname ? localSessions.hostname() : osHostname(); } catch { return osHostname(); } };
  async function rallyAsk(restArg) {
    if (WHO.current.agentLogin !== false) return say(AGENT_RALLY_REFUSAL.replace('Use your own login.', 'Switch to your own login (/profile).'), 'warn');
    const p = parseRallyArgs(restArg);
    if (!p.ok) return say(p.message, 'warn');
    if (!api.slotBroadcast) return say('Slots are not available in this mode, so there is no way to nudge a session. Nothing was posted.', 'warn');
    const left = rallyWindowLeft(readRallyState(rallyStatePath), rallyHost(), Date.now());
    if (left > 0) return say(rallyTooSoonLine(left), 'warn');
    const over = localSessions || {};
    let native = [];
    try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
    const plan = await gatherRally({ idleMin: p.idleMin }, {
      ...over, native: () => native, rows: async () => (await slotRowsBounded()).rows,
      ...(localSessions ? { lastActive: localSessions.lastActive || (() => new Map()) } : {}),
    });
    if (!plan.targets.length) {
      const skip = plan.skipped.length ? ` Skipped: ${plan.skipped.map((x) => `${x.name} (${x.why})`).join(', ')}.` : '';
      return say(`No running session here ${p.idleMin != null ? `idle over ${p.idleMin}m ` : ''}holds a slot, so nothing was posted.${skip}`, 'plain');
    }
    R.current.sessionsAsk = { verb: 'rally', name: 'rally', plan, text: p.text, at: Date.now() };
    return say(askText(rallyQuestion(plan, p.text), { keys: 'y nudge · n no', action: 'nudge them through their slots' }), 'ask');
  }
  async function rallyAct(a) {
    if (WHO.current.agentLogin !== false) return say('Not done: only a person can rally the sessions. Nothing was posted.', 'warn'); // the login may have changed since the ask
    say(`Nudging ${a.plan.targets.length}…`, 'dim');
    const me = roomMe();
    const r = await sendRally(a.plan, a.text, { api, statePath: rallyStatePath, host: rallyHost(), me, label: myLabel() || me, staggerMs: rallyStaggerMs });
    if (r.refused) return say(r.refused, 'warn');
    const lines = rallyReport(a.plan, r.results);
    const bad = r.results.some((x) => !(x && x.ok));
    lines.forEach((l, i) => say(whole(l), i === 0 ? (bad ? 'warn' : 'ok') : 'plain'));
    bump(n => n + 1);
    return undefined;
  }
  const roomSigned = () => { const d = myDisplay(); return d ? `${roomMe()} (${d})` : roomMe(); };
  const isMine = (m) => { const f = String(m?.from || ''); return f === roomMe() || f.startsWith(`${roomMe()} (`); };
  async function joinRoom(nm, { resume = false } = {}) {
    if (!api.slotJoin || !api.slotStream) return say('Rooms are not available in this mode.', 'warn');
    const rooms = SC.current.rooms;
    if (rooms.has(nm)) { if (!resume) say(`Already in #${nm}. #${nm} <text> posts; #${nm} alone makes it the default.`, 'dim'); return true; }
    const me = roomMe();
    if (!resume) {
      const r = await api.slotJoin(nm, me, myDisplay());
      if (!r.ok) { say(`#${nm}: ${r.message}`, 'warn'); return false; }
    }
    let since = null;
    try { // a one-line-each backlog of the last ~10, so a join lands in the middle of the conversation
      const rows = await (api.slotMessages ? api.slotMessages(nm, 10) : []);
      for (const m of rows) { dispatch({ type: 'slotmsg', line: roomLine(nm, m) }); since = m.created_at || since; }
    } catch { /* the live stream still starts; the backlog is a courtesy */ }
    if (R.current.closed) return false;
    const entry = { listener: null, unread: 0 };
    entry.listener = createSlotListener({
      open: (q, signal) => api.slotStream(nm, { since: q.since, excludeFrom: me, session: me }, signal),
      wait: api.slotWait ? ({ since: sn }) => api.slotWait(nm, { since: sn, excludeFrom: me }) : null,
      onMessage: (m) => {
        noteReply(m); noteSender(m);
        if (R.current.closed || !SC.current.rooms.has(nm) || isMine(m)) return;
        if (holdSlotMsg(m, `#${nm}`)) { rememberSender(m); return; } // DND
        if (SC.current.active !== nm) entry.unread += 1; // before the dispatch, so the status line's count is current
        dispatch({ type: 'slotmsg', line: roomLine(nm, m) }); AR.current.slotAt = Date.now(); // a room message just arrived: an auto restart waits while it is read
        rememberSender(m);
        if ((api.settings?.() || {}).slotBell !== 'off' && !AWAY.current.afk) { try { stdout?.write?.('\x07'); } catch { /* no tty */ } }
      },
      onState: (st) => { if (st.error && st.failures === 1 && !R.current.closed) streamPausedNote(`#${nm}`, st.error); },
    });
    rooms.set(nm, entry); bump(n => n + 1); // the status line's groups update now, even on a quiet resume
    entry.listener.start({ since });
    if (!resume) say(`Joined #${nm}. #${nm} <text> posts as ${roomSigned()}; #${nm} alone makes it the default target (a bare # undoes it); /leave ${nm} leaves.`, 'ok');
    return true;
  }
  async function leaveRoom(nm) {
    const e = SC.current.rooms.get(nm);
    if (!e) return say(`You are not in #${nm}. /rooms lists the rooms you are in.`, 'dim');
    e.listener?.stop(); SC.current.rooms.delete(nm);
    if (SC.current.active === nm) SC.current.active = null;
    bump(n => n + 1);
    const r = await api.slotLeave?.(nm, roomMe());
    say(r && !r.ok ? `Left #${nm} here; the server did not confirm (${r.message}).` : `Left #${nm}.`, r && !r.ok ? 'warn' : 'ok');
  }
  function showRooms() {
    const rooms = SC.current.rooms;
    if (!rooms.size) return say('No rooms joined. /join <slot> joins one (any slot in this org).', 'dim');
    for (const [nm, e] of rooms) {
      const live = e.listener?.state?.().connected ? '' : ' (reconnecting)';
      say(`${SC.current.active === nm ? '> ' : '  '}#${nm}  ${e.unread ? `${e.unread} unread` : 'no unread'}${SC.current.active === nm ? '  (default target)' : ''}${live}`, e.unread ? 'accent' : 'dim');
    }
  }
  async function setActiveRoom(nm) {
    if (!(await joinRoom(nm))) return;
    SC.current.active = nm; const e = SC.current.rooms.get(nm); if (e) e.unread = 0;
    say(`Default target is #${nm}: plain lines now post there. A bare # puts it back.`, 'ok');
  }
  async function postRoom(nm, text) {
    if (!api.slotSay) return say('Rooms are not available in this mode.', 'warn');
    if (!SC.current.rooms.has(nm) && !(await joinRoom(nm))) return;
    const r = await api.slotSay(nm, text, { roomSession: roomMe(), fast: true });
    if (!r.ok) return say(`#${nm}: ${r.message}`, 'warn');
    const e = SC.current.rooms.get(nm); if (e) e.unread = 0;
    dispatch({ type: 'slotmsg', line: { ...roomLine(nm, { from: roomSigned(), text, created_at: r.message?.created_at || new Date().toISOString() }, { out: true }), delivered: true } });
  }
  /** `/group-chat join|leave|<text>` and /join, /leave: a typed slot name is checked BEFORE "Ask Quox". */
  async function slotNameCommand(cmdWord, rest) {
    let nm = roomName(cmdWord.replace(/^\//, ''));
    if (!nm || !api.slots) return false;
    let rows = null;
    try { rows = await api.slots(); } catch { return false; }
    const hit = uniqueSquash(nm, (Array.isArray(rows) ? rows : []).map(x => x.name));
    if (!hit) return false;
    nm = hit.toLowerCase();
    const t = String(rest || '').trim();
    if (/^join$/i.test(t)) await joinRoom(nm);
    else if (/^leave$/i.test(t)) await leaveRoom(nm);
    else if (!t) await setActiveRoom(nm);
    else await postRoom(nm, t);
    return true;
  }
  React.useEffect(() => { // rooms are server truth: a restarted named window rejoins quietly
    // keyed like roomMe(): the name, else the conversation an unnamed window joined under (restart resumes it)
    const me = SN.current.name || resumeConversation;
    if (blocked || demoLabel || !api.slotRooms || !me) return;
    api.slotRooms(me).then((rows) => { for (const r of rows) joinRoom(String(r.slot_name), { resume: true }); }).catch(() => {});
  }, []);

  async function slotLog(nArg) {
    const nm = where.current.slot;
    if (!nm) return say('No slot held. /slot <name> gives this session one.', 'warn');
    if (!api.slotMessages) return say('Slots are not available in this mode.', 'warn');
    const n = Math.min(Math.max(parseInt(nArg, 10) || 20, 1), 100);
    let rows;
    try { rows = await api.slotMessages(nm, n); } catch (e) { return say(`slot ${nm}: ${e?.message || 'failed'}`, 'warn'); }
    if (!rows.length) return say(`No messages in ${nm} yet.`);
    say(`Last ${rows.length} in ${nm} (seen by Quox):`);
    for (const m of rows) { // SLOT-RUN: an old run request is shown, never armed (only a live one can be answered)
      noteSender(m); const rq = runRequest(m);
      dispatch({ type: 'slotmsg', line: { ...slotLine(m), full: true, ...(rq ? { run: { ...rq, runnable: false, danger: null, refuse: 'it was sent earlier, and only a live request can be answered here' } } : {}) } });
    }
    return undefined;
  }
  async function sendFile(slot, p) {
    const f = prepareFile(p, { cwd: realCwd() });
    if (!f.ok) return say(f.message, 'warn');
    if (f.hits) {
      SC.current.pendingFile = { slot, f, at: Date.now() };
      return ask(`Send it to ${slot} with ${f.hits === 1 ? 'that' : 'those'} redacted?`, { action: `send ${f.name} to slot ${slot}, ${f.hits} value${f.hits === 1 ? '' : 's'} replaced by [redacted]`, reason: `${f.name} has ${f.hits} secret-shaped value${f.hits === 1 ? '' : 's'}.` });
    }
    return sendToSlot(slot, fileMessage({ name: f.name, body: f.body, size: f.size }), { draft: null });
  }
  // Startup: the slot this profile last held in this directory, free or stale (or still under our old label), is offered once.
  React.useEffect(() => {
    if (blocked || demoLabel || restartSlot || !api.checkoutSlot || !api.slots) return;
    const rec = loadLastSlot({ profile, cwd: realCwd(), path: slotRecordPath });
    if (!rec) return;
    if (restartDeclined && restartDeclined === rec.slot) return; // this window already said no; a restart must not re-ask (a fresh launch has no carry)
    api.slots().then((rows) => {
      const row = (Array.isArray(rows) ? rows : []).find(x => String(x.name) === rec.slot);
      if (!row || SC.current.slot || R.current.closed) return; // only this window's own checkout suppresses the ask, not an inherited one
      const mine = row.holder_session && rec.session && row.holder_session === rec.session;
      if (row.state === 'free' || row.state === 'stale' || !row.holder_session || mine) {
        SC.current.reattach = { slot: rec.slot, take: Boolean(mine || row.state === 'stale'), at: Date.now() };
        ask(`Reattach to slot ${rec.slot}?`, { action: `/slot ${rec.slot}` });
      }
    }).catch(() => { /* no ask when the server cannot say */ });
  }, []);
  React.useEffect(() => { if (resume && !blocked) resumeCmd(resume === true ? '' : String(resume), { fromRestart: Boolean(restartAttach) }); }, []);
  React.useEffect(() => { if (!blocked && !demoLabel) aiConnected().then((st) => { R.current.noAi = st === false ? true : st === true ? false : undefined; bump(n => n + 1); }); }, []);
  // Tips (tips.js): mode, rotation and "already used" persist on the profile (quoxon.tips / tipsSeen / tipsUsed).
  // QUOXON-MOUSE: optional mouse (default off, saved per profile; selection-safe.test.jsx forbids tracking by default). `tty` = tracking is on at the terminal right now.
  const MO = React.useRef(null);
  MO.current ??= { on: (api.settings?.() || {}).mouse === 'on', tty: false, chain: Promise.resolve(), drag: null, sel: null, view: null, last: null, onCursor: null, exitFn: null, toast: null };
  const TODO_MAP = React.useRef(null); // /todos short ids (td1, do2, dn3) -> real item ids, as last shown
  const TP = React.useRef(null);
  TP.current ??= (() => { const q = api.settings?.() || {}; const arr = (v) => (Array.isArray(v) ? v.filter(x => typeof x === 'string') : []); return { mode: normaliseMode(q.tips) || DEFAULT_MODE, seen: arr(q.tipsSeen), used: arr(q.tipsUsed) }; })();
  const showTip = async ({ startup: atLaunch = false } = {}) => {
    const t = TP.current;
    if (t.mode === 'off') return atLaunch ? undefined : say('Tips are off. /tip-settings all turns them back on.');
    let hosts; try { hosts = await api.hostCount?.(); } catch { hosts = undefined; } // unknown never skips a tip
    if (atLaunch && S.current.approvals.length) return undefined; // never over an approval
    let plugins; try { plugins = await api.installedPlugins?.(); } catch { plugins = undefined; } // unreadable = plugin tips hidden
    const signals = { hosts, modelFavs: MP.current.prefs.favourites.length, rows: RW.current.all().length };
    const contract = R.current.contract || null;
    const r = nextTip({ mode: t.mode, contract, plugins, signals, used: t.used, seen: t.seen });
    if (!r.tip) return atLaunch ? undefined : say('No tips to show right now for this install.');
    t.seen = r.seen; api.saveSetting?.('tipsSeen', t.seen);
    if (R.current.sleep) return undefined; // no tip over the sleep screen
    return dispatch({ type: 'tip', text: tipText(r.tip), cmd: r.tip.try });
  };
  const tipStarted = React.useRef(false);
  // What's new (whatsnew.js): once per newer build; first ever run only records. Wins the startup slot over the tip.
  const showWhatsNew = () => {
    if (!whatsNewStartup || blocked || demoLabel) return false;
    const st = api.settings?.() || {};
    const r = startupWhatsNew({ build: version, last: st.whatsNew, entries: whatsNewEntries });
    if (r.record) api.saveSetting?.('whatsNew', r.record);
    if (welcome || !startupEnabled(st)) return false;
    if (r.show.length) { dispatch({ type: 'whatsnew', items: r.show.map(e => ({ title: e.title, cmd: tryText(e) })), more: r.more }); return true; }
    const line = startupCommandLine(unseenCommands({ registry: visibleRegistry(), seen: st.whatsNewSeen })); // /whatsnew marks them seen
    if (!line) return false;
    dispatch({ type: 'whatsnew', head: "What's new", pad: true, items: [{ title: line, cmd: '' }], more: 0 });
    return true;
  };
  const startupTip = () => {
    if (tipStarted.current || blocked) return;
    tipStarted.current = true;
    const shown = showWhatsNew();
    if (tipStartup && !welcome && !shown) showTip({ startup: true });
  };
  React.useEffect(() => { // AS-6: a restart as the person carried `/sessions attach|kill X`: run it (its own checks and yes or no)
    const act = parseSessionsCarry(restartSessions);
    if (!act || blocked || demoLabel) return;
    sessionsVerb(act, { fromCarry: true }); // still an agent somehow: the plain refusal, never a second restart offer
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => { // STARTUP OFFER: agent login + human logins on this machine => ask once to restart as the human
    if (!startupSwitchOffer || blocked || demoLabel || R.current.startupSwitchOffered) return;
    R.current.startupSwitchOffered = true;
    offerStartupSwitch();
  }, []);
  React.useEffect(() => { // LAZY-AI-CLI: first launch after setup: one line, then a y/N card per missing CLI (admins only; never a wall)
    if (blocked || !welcome || !api.providerCliStatus || !api.providerCliPlan) return;
    api.providerCliStatus().then(async (st) => {
      const missing = missingTools(st);
      if (!missing.length) return;
      const first = await api.providerCliPlan(missing[0]);
      if (!first?.ok) return; // not an instance admin (or npm unreachable): no suggestion they cannot act on
      say(SUGGEST_LINE);
      R.current.installQueue = missing.slice(1);
      say(planLine(first), 'dim');
      R.current.installAsk = { tool: missing[0], plan: first, at: Date.now() };
      ask(offerQuestion(missing[0], first), { action: `install ${INSTALL_TOOLS[missing[0]].name}`, reason: `${INSTALL_TOOLS[missing[0]].vendor}'s own package, downloaded from npm onto this server.` });
    }, () => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => {
    if (!blocked && api.capabilities) api.capabilities().then((res) => { R.current.contract = capabilityMap(res); startupTip(); }, () => startupTip());
    else startupTip();
  }, []);

  React.useEffect(() => {
    if (columns != null) { setCols(clampCols(columns)); return undefined; }
    // Only the live region repaints at the new width (R3 D2): the stdout proxy (term.js) erases the old frame
    // by its reflowed height, so no ghost composers, and history is never reprinted into scrollback.
    const onResize = () => setCols(clampCols((stdout.columns || 80) - 1));
    onResize.resizeFirst = true; // term.js runs Ink's own resize repaint a beat later, after this commits the new width
    stdout?.on?.('resize', onResize);
    onResize(); // a resize between first render and this subscription (a restart replay) must not leave the old width
    return () => stdout?.off?.('resize', onResize);
  }, [stdout, columns]);
  // DRAGONS (VULCAN hold 1): any resize while the stage is up re-renders the app FIRST (rows-only changes too), so a shrink
  // drops the stage before Ink's own resize repaint (term.js runs that RESIZE_SETTLE_MS later).
  React.useEffect(() => {
    const onStageResize = () => { if (R.current.stageShown) bump(n => n + 1); if (R.current.saver) saverTick(); }; // DRAGONS /screensaver: repaint at the new fit, or end under 40x12
    onStageResize.resizeFirst = true;
    stdout?.on?.('resize', onStageResize);
    return () => stdout?.off?.('resize', onStageResize);
  }, [stdout]);

  R.current.startedAt ??= Date.now();
  const where = React.useRef(slotAgent || detectSlotAgent());
  React.useEffect(() => { OC.current.slotChanged(where.current.slot || null); }); // AS-13: the OCULUS lane header follows this window's slot
  // Session name (top rule) and the attached agent. The name is saved locally once a conversation id exists.
  const SN = React.useRef({ name: cleanName(sessionName), saved: null, agent: null, baseAgent: where.current.agent ?? null });
  React.useEffect(() => {
    const id = S.current.ctx.conversationId; const key = `${id}|${SN.current.name}`;
    if (SN.current.name && id && SN.current.saved !== key) { SN.current.saved = key; saveName(id, SN.current.name, namesPath, { profile, org: R.current.orgName ?? org ?? null }); }
  });
  // TUI SESSION LOG (quox#2310): at mount, the whole log for this session key (every page), shown before anything new under
  // one dim divider. Dedupe: a line whose cid the restart snapshot already shows, or that this window appended itself
  // while the read ran, is skipped; restored lines are marked restored and never appended again.
  React.useEffect(() => {
    const L = LOGR.current; if (!L) return undefined;
    let live = true;
    const shown = new Set((RH.current?.items || []).map((it) => it.logCid).filter(Boolean));
    L.log.readAll().then((lines) => {
      if (!live || R.current.closed || !lines) return;
      const items = [];
      for (const l of lines) { if (l.cid && (shown.has(l.cid) || L.log.mine.has(l.cid))) continue; const it = itemOfLine(l); if (it) items.push({ ...it, id: `sl-${l.seq}` }); }
      if (items.length) dispatch({ type: 'history.add', items: [{ id: 'sl-divider', kind: 'note', text: SESSION_LOG_DIVIDER, tone: 'dim' }, ...items] });
    }, () => {});
    return () => { live = false; L.log.stop({ flush: true }); };
  }, []);

  // Live approvals count: refreshed from the inbox every 30 s. A failed refresh keeps the last
  // known count and records the error; it never reads as "0 waiting".
  // The org's name, or "org …H398" while it is unknown; never a raw ULID. A lookup that failed at startup (server down)
  // is retried on the next successful poll (owner 2026-10-18).
  const orgShown = () => orgLabel(R.current.orgName ?? org, R.current.orgId ?? api.orgId?.() ?? null);
  const retryOrgName = async () => {
    const cur = R.current.orgName ?? org;
    if ((cur && !isOrgId(cur)) || !api.orgs || R.current.orgLookup) return;
    const id = R.current.orgId ?? api.orgId?.() ?? null; if (!id) return;
    R.current.orgLookup = true;
    try {
      const hit = (await api.orgs()).find((o) => o?.id === id);
      const nm = hit?.name || hit?.slug;
      if (nm && !isOrgId(nm)) { R.current.orgName = nm; dispatch({ type: 'notify', patch: {} }); }
    } catch { /* still unknown: the next successful poll tries again */ } finally { R.current.orgLookup = false; }
  };
  // HITL-INBOX-BAR: unread inbox items on the status area + one stream line per new arrival. A failed read keeps the last bar.
  // The inbox list read can be heavy on the auth service (seconds per call), and every window polls: the bar backs off in
  // proportion to the last read's cost (INBOX_BAR_COST_X, capped at INBOX_BAR_MAX_MS), reads 10 items, one read in flight
  // per window (2026-10-27 auth overload: every window read 30 items every 4s at ~3.4s each and pegged auth).
  const inboxMutes = () => activeMutes((api.settings ? api.settings() : (R.current.sessionSettings ||= {})).inboxMutes); // per profile, in the CLI settings
  const barOpts = () => ({ mutes: inboxMutes(), announced: (R.current.inboxAnnounced ||= new Map()) });
  const refreshInboxBar = async ({ force = false } = {}) => {
    if (!api.inboxItems) return;
    const t = Date.now();
    const gap = Math.min(INBOX_BAR_MAX_MS, (R.current.inboxCost || 0) * INBOX_BAR_COST_X);
    if (R.current.inboxBusy || (!force && t - (R.current.inboxAt || 0) < gap)) return;
    R.current.inboxBusy = true; R.current.inboxAt = t;
    const epoch = R.current.inboxEpoch || 0;
    try {
      const items = await api.inboxItems({ limit: INBOX_BAR_READ });
      R.current.inboxCost = Date.now() - t;
      if (epoch !== (R.current.inboxEpoch || 0)) return; // an org switch landed while this read was in flight: it belongs to the old org
      if (!R.current.inboxSeen && items.length) { try { R.current.inboxSeen = loadSeen(api.settings?.(), R.current.orgId ?? api.orgId?.() ?? null); } catch { /* no saved watermark: baseline from this read */ } }
      const before = R.current.inboxSeen?.size || 0;
      const a = arrivals(items, R.current.inboxSeen || null);
      R.current.inboxSeen = a.ids;
      if (a.ids.size !== before) { try { api.saveSetting?.('inboxSeenByOrg', withSeen(api.settings?.(), R.current.orgId ?? api.orgId?.() ?? null, a.ids)); } catch { /* persisting is best effort */ } }
      const top = newestFirst(items);
      R.current.inboxList = top;
      const numOf = (it) => numberOf(top, it); // each arrival names its own absolute /inbox N (the read is page 1, so #1 is the newest)
      const ann = announceFresh(a.fresh, barOpts().announced, { mutes: inboxMutes() }); // repeats of an announced title and muted sources print nothing
      const lines = collapseArrivals(ann.print, numOf, arrivalLine); // APPROVAL-BURST: a burst of one agent's same-tool approvals is ONE line
      if (AWAY.current.afk) { const col = (AWAY.current.col ||= newCollected()); for (const it of a.fresh) if (!isApprovalItem(it) && !isMuted(it, inboxMutes())) col.inbox.push(it); } // DND: collected for /morningreport, never announced
      if (!AWAY.current.afk) for (const l of lines.slice(0, 3)) say(l, 'warn'); // AFK-QUIET-CARDS: away keeps notices quiet
      if (lines.length > 3 && !AWAY.current.afk) say(`📨 ${lines.length - 3} more · /inbox`, 'warn');
      dispatch({ type: 'notify', patch: { inboxBar: inboxBarText(items, cols, barOpts()) } });
    } catch { R.current.inboxCost = Math.max(R.current.inboxCost || 0, Date.now() - t, 3000); /* a failed read backs off too; the last bar stays */ } finally { R.current.inboxBusy = false; }
  };
  // ONE pending set (transcript HIGH c80bcdf776d2): the bar count, the roster's approval row(s) and the all-clear all read the
  // approvals poll's items. The roster endpoint's own approval rows are replaced by rows derived from that set, atomically.
  const syncApprovalRows = () => {
    const ro = R.current.roster;
    if (!R.current.waitApprovals || !ro.allRows || !api.roster) return; // no roster source in this window: the bar count alone speaks
    // AS-24: the roster's approval rows are the waiting model's (approvals for you, in this org); none while it is unknown
    const open = approvalsWaiting().rows || [];
    const now = Date.now();
    const keep = (x) => x.kind !== 'approval';
    const next = [...ro.allRows.filter(keep), ...open.map((it) => fromApproval(it, now)).filter(Boolean)];
    const same = (ro.allRows || []).filter((x) => x.kind === 'approval').map((x) => x.id).join() === open.map((x) => x.id).join() && ro.allRows.length === next.length;
    if (same) return; // nothing changed: keep the selection as it is
    ro.allRows = next; ro.rows = selectRows(next, { all: ro.all });
    if (!ro.rows.length) { ro.focus = false; ro.peek = false; ro.confirm = null; }
    ro.sel = Math.min(ro.sel, Math.max(0, ro.rows.length - 1));
  };
  // Owner 2026-11-23 ("never clears"): the other-open / unseen counts beside the approvals count came from the last
  // away/sitrep card and were never refreshed. While they show, re-read the away digest (throttled); a failed read
  // leaves them standing until they expire (waiting.js SCOPE_TTL_MS), never a false all-clear.
  const refreshScope = () => {
    const sc = R.current.scope || (R.current.scope = { busy: false, at: 0 });
    if (!api.away || sc.busy || !scopeRefreshDue(S.current.notify, Date.now(), sc.at)) return;
    sc.busy = true; sc.at = Date.now();
    const since = new Date(AWAY.current.last || Date.now() - 3600000).toISOString();
    Promise.resolve().then(() => api.away(since)).then((d) => { if (d && typeof d === 'object') dispatch({ type: 'notify.scope', data: d }); }, () => {}).finally(() => { sc.busy = false; });
  };
  const refreshNotify = async () => {
    if (BL.current) return;
    const N = R.current.notify || (R.current.notify = { fails: 0, authLost: false });
    try {
      const readAt = Date.now();
      const orgAt = waitOrgId(); // AS-24 one org scope: a read that lands after an org switch belongs to the old org
      const items = await api.approvals();
      if (orgAt !== waitOrgId()) return;
      if (N.authLost) say('Signed in again: approvals are back.', 'ok');
      else if (N.slow) say('Quox server is back.', 'ok');
      N.fails = 0; N.authLost = false; N.slow = false; R.current.readOkAt = Date.now();
      R.current.deckItems = groupApprovals(items, { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item)); // QUOXDECK: numbered as /approvals N
      const forMe = setApprovalsRead(items, orgAt) || []; // AS-24: THE waiting model; yours are waiting on someone else: not counted, never auto-opened
      refreshInboxBar(); // HITL-INBOX-BAR: rides the same poll, never blocks it
      refreshScope(); // the bar's away/sitrep counts stay live: re-read the digest while they show (never awaited)
      if (api.otherOrgApprovals && !R.current.othersBusy) { // other orgs' counts: the helper's own 60s cache bounds the cost; never awaited, never blocks
        R.current.othersBusy = true;
        Promise.resolve().then(() => api.otherOrgApprovals()).then(async (v) => { if (v?.checked && orgAt === waitOrgId()) { R.current.othersLast = mergeOthers(R.current.othersLast, v); dispatch({ type: 'notify', patch: { others: R.current.othersLast } }); /* quox#2037: a failed read keeps the last count */ await autoOthers({ ...v, waiting: R.current.othersLast }); orgOfferMaybe(v); } }, () => {}).finally(() => { R.current.othersBusy = false; });
      }
      retryOrgName();
      dispatch({ type: 'inbox.sync', ids: items.map(i => i.id) });
      R.current.openIds = { ids: new Set(items.map(i => i.id)), at: Date.now() }; // a walk skips a card answered elsewhere since it started
      walkWatch(R.current.openIds.ids, readAt); // TUI-CARD-SYNC: the card on screen, answered in another window, closes here too (never awaited)
      walkWatchOrg(); // TUI-STALE-CARD: the same for another org's card on screen (never awaited)
      // Provider paths that emit no approval.requested still surface here, as the same card.
      for (const raw of items) {
        if (notYoursToDecide(raw, api.userId?.() || null)) continue; // NOT-YOURS-TO-DECIDE: never an inline y/n card for a card you cannot decide
        const item = await enrichPlanItem(raw, { objectiveGet: api.objectiveGet, agents: api.agents, orgs: api.orgs, cache: (R.current.planCache ||= new Map()) });
        dispatchEv({ type: 'approval.found', item, since: R.current.startedAt, userId: api.userId?.() || null });
      }
      autoArrive(forMe); // APPROVALS-AUTO: after the loop, so this conversation's own inline cards are already known (and skipped)
    } catch (e) {
      N.fails++; // counted apart from an empty inbox
      const msg = e?.message || 'failed';
      if (!e?.transient && (e?.status === 401 || isSessionDead(e) || /No authentication token|service key|unauthori[sz]ed/i.test(msg))) {
        N.authLost = true;
        markSignedOut(e?.reason || null); // one card, then the pollers go quiet until /login
        dispatch({ type: 'notify', patch: { error: null } });
        return;
      }
      if (e?.transient && !N.slow) { N.slow = true; say('Quox server is slow or unreachable, retrying.', 'warn'); } // QUOXON-FW12: not signed out
      // APPROVALS-POLL: one or two misses keep the last-known count on screen; only a sustained failure blanks it.
      if (approvalsPollStale({ fails: N.fails, lastOkAt: R.current.readOkAt ?? R.current.startedAt, now: Date.now() })) dispatch({ type: 'notify', patch: { error: msg, slow: true } });
    }
  };
  React.useEffect(() => {
    // Back off on repeated failure (x2 per miss, capped at 60 s); the normal cadence returns after one success.
    let timer = null, stopped = false;
    const tick = async () => {
      // Stale sign-in: the credentials file changed (another window refreshed, or `quox login` ran). While this
      // window reads as signed out, re-read them and retry once; a still-dead session just marks itself again.
      try {
        if (api.credentialsChanged?.() && BL.current && signedOutRef.current && api.reloadCredentials?.()) {
          setSignedOut(null); BL.current = blockedProp || null;
          R.current.notify = { fails: 0, authLost: false };
          refreshRoster();
        }
      } catch { /* a failed stat never blocks the poll */ }
      await refreshNotify();
      if (stopped) return;
      const f = R.current.notify?.fails || 0;
      timer = setTimeout(tick, f ? Math.min(60000, notifyMs * 2 ** Math.min(f, 12)) : notifyMs);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);

  // #904 part 3: a provider refusing turns (weekly limit, no credits) shows in the status area before
  // you type into it. Polled once a minute; a failed read keeps the last answer (never "fine").
  React.useEffect(() => {
    if (!api.providerHealth) return undefined;
    let timer = null, stopped = false;
    const tick = async () => {
      if (!BL.current) {
        const list = await api.providerHealth();
        // Only the provider this window uses (owner 2026-10-15: "only need to know if using openai"): the chosen
        // model's provider, else the provider the last turn ran on. Unknown yet: say nothing; a failing turn says why.
        const mine = String(MC.current?.provider || S.current?.ctx?.provider || '').toLowerCase();
        const hits = list ? list.filter(e => mine && String(e.provider || '').toLowerCase() === mine) : null;
        if (hits) {
          // Limited / out of credits on the model in use: offer a working one (y/N), never switch on its own.
          // Dismissed (n/Esc/chat) stays dismissed until the health state changes.
          let offer = null;
          try {
            const sig = JSON.stringify(list.map(e => [e.provider, e.state, e.resets_at || null]));
            if (R.current.limitedSig !== sig) { R.current.limitedSig = sig; R.current.limitedDismissed = false; }
            if (hits.length && !R.current.limitedDismissed && api.connections) {
              const [res, caps] = await Promise.all([api.connections(), api.capabilities ? api.capabilities() : null]);
              offer = limitedOffer(list, MC.current, res, caps, mine);
            }
          } catch { /* no offer is the safe answer when the server cannot say what is ready */ }
          R.current.limitedAsk = offer ? { ...offer, at: Date.now() } : null;
          const lines = hits.map(e => `⚠ ${e.line || e.provider + ' ' + e.state}: chat on it fails until then`);
          // QUOXON terminal login: a limited Claude names /claude login (the status area shows two alert rows: the
          // banner, then the switch offer when there is one, else this hint line).
          const claudeHint = limitedHintLine(hits);
          R.current.limitedBase = claudeHint ? [...lines, claudeHint] : lines.slice();
          if (offer) lines.push(askText(`Switch to ${offer.id} (${offer.why})${claudeHint ? `, ${CLAUDE_SWITCH_EXTRA}` : ''}?`));
          else if (claudeHint) lines.push(claudeHint);
          dispatch({ type: 'notify', patch: { providerLines: lines } });
        }
      }
      if (!stopped) timer = setTimeout(tick, 60000);
    };
    tick();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);

  // Roster: refreshed from real list endpoints. A failing source adds no rows and is named in /roster.
  const refreshRoster = async () => {
    if (BL.current || !api.roster) return;
    try {
      let r = await api.roster(Date.now());
      const R0 = R.current.roster;
      const prevKey = R0.rows[R0.sel]?.key;
      applyProgress(r.rows, (R0.progress ||= new Map()), Date.now());
      R0.allRows = r.rows; R0.alerts = backgroundAlerts(r.rows); R0.sources = r.sources;
      r = { ...r, rows: selectRows(r.rows, { all: R0.all }) };
      R0.rows = r.rows; syncApprovalRows(); R0.at = Date.now(); // when these rows were last read: a sign-out shows them as "as of" this time
      if (!AWAY.current.afk) DC.current.watchRoster(rowsWithoutLoopCards(R0.allRows, (id) => LC.current.has(id))).then((shown) => { if (shown) bump(n => n + 1); }, () => {}); // an objective or loop that just finished or failed summons its dragon (companion mode on, not while typing)
      const at = R0.rows.findIndex(x => x.key === prevKey);
      R0.sel = at >= 0 ? at : Math.min(R0.sel, Math.max(0, R0.rows.length - 1));
      if (!R0.rows.length) { R0.focus = false; R0.peek = false; R0.confirm = null; }
      if (!R.current.closed) bump(n => n + 1);
    } catch { /* api.roster handles per-source failures; nothing to show */ }
  };
  React.useEffect(() => {
    refreshRoster();
    let lastAt = Date.now();
    const id = setInterval(() => { // quox#1606: an idle window re-reads the roster once a minute, not every rosterMs
      const now = Date.now();
      if (!pollDue({ now, lastAt, everyMs: rosterMs, idle: idleNow(now) })) return;
      lastAt = now; refreshRoster();
    }, rosterMs);
    return () => clearInterval(id);
  }, []);

  // Roster clock: finished rows fade out and drop locally at their expiry (runs on the motion clock's ticks).
  const expireRoster = () => {
    const ro = R.current.roster;
    if (!ro.rows.length) return false;
    const now = Date.now();
    if (ro.rows.some(r => isExpired(r, now))) {
      const selKey = ro.rows[ro.sel]?.key;
      ro.rows = ro.rows.filter(r => !isExpired(r, now)); ro.allRows = ro.allRows.filter(r => !isExpired(r, now));
      const at = ro.rows.findIndex(r => r.key === selKey);
      ro.sel = at >= 0 ? at : Math.min(ro.sel, Math.max(0, ro.rows.length - 1));
      if (!ro.rows.length) { ro.focus = false; ro.peek = false; ro.confirm = null; }
      return true;
    }
    return false;
  };

  // ---- motion: ONE clock for every animation and visible tick (motion/clock.js). Each render declares what it
  // still needs (frames, a second tick, a one-shot wake); with nothing declared there is no timer at all.
  const clockRef = React.useRef(null);
  const framesRef = React.useRef(null);
  if (!framesRef.current) framesRef.current = createFrames();
  const lastAppRender = React.useRef(0);
  const ringRef = React.useRef(null);
  const dividerSlowRef = React.useRef({}); // TUI-DIVIDER: per-turn slow-redraw marker (dividerRule.noteFrameGap)
  const mountedAt = React.useRef(Date.now());
  // quox#1606: no input for idleAfterMs (or focus out with nothing typed since) and no turn running = idle; the roster stops spinning and its ages tick slowly.
  const idleNow = (now = Date.now()) => windowIdle({ now, lastInputAt: K.current.lastDataAt, mountedAt: mountedAt.current, blurredAt: R.current.blurredAt ?? null, busy: Boolean(S.current.turn), idleAfterMs });
  const rosterMotion = () => motionOn && !mono();
  const onClockTick = React.useRef(null);
  onClockTick.current = () => {
    if (R.current.closed) return;
    R.current.tickPerf = performance.now();
    const now = Date.now();
    if (!introDone.current && now - introStart.current >= introMs) { finishIntro(); return; }
    if (R.current.saver) { saverTick(now); if (R.current.saver) { clockRef.current.schedule(demands(), now); return; } } // DRAGONS /screensaver: painted straight to the alternate screen, the app does not re-render
    framesRef.current.emit(now); // animated leaves re-render themselves
    if (expireRoster() || appDue(now)) bump(n => n + 1); // structural change: the whole view
    else clockRef.current.schedule(demands(), now);
  };
  // The newest protocol stage stays live (its icon pulses) while it is the last thing that happened in the turn.
  const isActiveStage = (st, i) => i === st.history.length - 1 && Boolean(st.turn) && !st.blocks.length && st.history[i].kind === 'trace';
  // The app itself re-renders on a tick only when something it lays out is due (not for every frame).
  function appDue(now) {
    const s0 = S.current;
    if (!introDone.current) return true;
    if (R.current.stageFit?.hidden && now >= R.current.stageFit.holdUntil) return true; // DRAGONS: a shrink's debounce is over: the stage returns at the new fit
    if (R.current.stageShown && stageSync(R.current.stage, S.current.blocks, now) !== R.current.stage) return true; // DRAGONS: the stage lands or leaves: the live region gets its rows back
    if (rosterDue({ rows: R.current.roster.rows, now, lastRenderAt: lastAppRender.current, motion: rosterMotion(), idle: idleNow(now) })) return true; // roster ages, and pulse spinner frames for a moving row (quox#1606: never idle, never a static glyph)
    if (motionOn) {
      if (commitLimit(s0) > committedRef.current && !fxActive(s0.history[committedRef.current], now) && !isActiveStage(s0, committedRef.current)) return true; // commit to Static
      for (const r of R.current.roster.rows) if (rosterFx(r.key, now) != null || !rosterSeen.current.has(r.key)) return true;
    }
    const card0 = s0.approvals[0];
    if (card0) {
      const age = now - (card0.displayedAt ?? card0.shownAt);
      if (motionOn && (age < 1000 || R.current.cardMidAnim)) return true; // arrival animation, plus one settled render if the last draw was mid-animation (a late tick on a loaded box left the title scrambled for good)
      if (!R.current.armedShown && age >= 300) return true; // the card arms
    }
    return false;
  }
  if (!clockRef.current) clockRef.current = new Clock(() => onClockTick.current());
  if (motionStats) motionStats.clock = clockRef.current;
  React.useEffect(() => () => clockRef.current.stop(), []);
  const demands = () => {
    const sv = R.current.saver; // DRAGONS /screensaver: nothing else draws while it is up; its own step or the next dragon is the only demand
    if (sv) return [saverDemand({ animating: sv.animating, startedAt: sv.startedAt, endsAt: sv.endsAt })];
    const s0 = S.current, now = Date.now(), d = [];
    if (!introDone.current) d.push({ every: INTRO_FRAME_MS });
    if (s0.turn) d.push(motionOn ? { every: FRAME_MS } : { every: SECOND_MS, since: s0.turn.startedAt });
    const card0 = s0.approvals[0];
    if (card0) { const at = (card0.displayedAt ?? card0.shownAt) + 320; if (now < at) d.push(motionOn ? { every: FRAME_MS } : { at }); }
    const rosterEvery = rosterTickMs({ rows: R.current.roster.rows, now, motion: rosterMotion(), idle: idleNow(now) }); // quox#1606: the spinner only for a moving row while someone is here; ages by the second only under a minute
    if (rosterEvery != null) d.push({ every: rosterEvery });
    if (ringAnimating(ringRef.current)) d.push({ every: FRAME_MS }); // the ring settling after the turn
    if (motionOn && !mono() && dividerLive(s0.divider, now)) { // TUI-DIVIDER: the AOCL strip, then its green/red hold; nothing once it is over
      d.push({ every: FRAME_MS });
      if (s0.divider.endedAt != null) d.push({ at: s0.divider.endedAt + (s0.divider.phase === 'done' ? GREEN_MS : RED_MS) + 1 });
    }
    if (DC.current.animating()) d.push({ every: motionOn && !mono() ? FRAME_MS : 500 }); // companion dragon: paced like the classic one, frames come from the cache (dragon/frames.js)
    if (dragonActive(now, !motionOn || mono())) d.push({ every: motionOn && !mono() ? 40 : 500 }); // /dragon and the cinematic moods (qmotion DragonLive)
    if (motionOn && fxBusy(now)) d.push({ every: FRAME_MS }); // reveals in flight
    const sl = R.current.sleep;
    if (sl) d.push({ every: sl.wakeAt != null ? 50 : sl.still ? 1000 : 120 }); // sleep screen: low frame rate (shimmer, slow sway)
    if (dragonTalkVisible(now)) d.push({ every: motionOn && !mono() ? 60 : 500 }); // /dragon explain|ask
    if (flyActive(now)) d.push({ every: R.current.fly.still ? 500 : 60 }); // /dragon-fly
    if (R.current.stageFit?.holdUntil > now) d.push({ at: R.current.stageFit.holdUntil + 1 }); // DRAGONS: the stage returns after a shrink's debounce
    if (R.current.stageShown) d.push({ every: motionOn ? FRAME_MS : 250 }); // DRAGONS: the delegation stage (its frames, its resize gate, its land)
    return d;
  };
  React.useEffect(() => { if (!R.current.closed) clockRef.current.schedule(demands()); });
  // The companion dragon appears and leaves outside any App render (its own leaf and timers): re-arm the clock when it does, or it would get no frames until something else rendered.
  const rearm = React.useRef(null); rearm.current = () => { if (!R.current.closed) clockRef.current.schedule(demands()); };
  React.useEffect(() => DC.current.subscribe(() => rearm.current()), []);

  const fxEnd = (e) => Math.max(e.at + revealSpan(e.timing) * 1000, e.settleAt != null ? e.settleAt + revealSpan(TIMING.settle) * 1000 : 0);
  const fxActive = (item, now) => { const e = fxRef.current.get(item.id); return Boolean(e) && now < fxEnd(e); };
  const fxFor = (item, now) => {
    const e = fxRef.current.get(item.id);
    if (!e || now >= fxEnd(e) || R.current.exiting) return null;
    return { e: (now - e.at) / 1000, timing: e.timing, settle: e.settleAt != null ? (now - e.settleAt) / 1000 : null };
  };
  const registerFx = (item, now) => {
    const t = revealTimingFor(item);
    if (!t) return;
    if (item.kind === 'object' && !fxRef.current.has(item.id) && cardTallerThanScreen(item, cols, termRows(stdout) ?? 40, now)) return; // TUI-UX #5: a card taller than the screen never decodes in (it would leave a garbled copy in scrollback)
    if (item.kind === 'note' && !fxRef.current.has(item.id) && typeof item.text === 'string' && item.text.includes('\n') && noteRows(item.text, cols, item.tone) > Math.max(2, (termRows(stdout) ?? 40) - (chromeH.current ?? 8) - 2)) return; // AS-20: a note taller than the live region never reveals (it would draw the clipped "latest lines" part, then print in full again)
    const e = fxRef.current.get(item.id);
    if (!e) { fxRef.current.set(item.id, { at: now, timing: t, running: item.kind === 'tool' && item.status === 'running', settleAt: null }); if (motionStats) (motionStats.reveals ||= []).push({ id: item.id, kind: item.kind, text: item.text ?? null, timing: t }); } // motionStats: which items started a decode-in, for a test that cannot rely on sampling a 0.28 s window
    else if (e.running && item.status !== 'running' && e.settleAt == null) e.settleAt = now;
  };
  const rosterFx = (key, now) => { const at = rosterSeen.current.get(key); const e = at == null ? null : (now - at) / 1000; return e != null && e < revealSpan(TIMING.roster) ? e : null; };
  function fxBusy(now) {
    const s0 = S.current;
    if (commitLimit(s0) > committedRef.current) return true;
    if (s0.blocks.some(b => fxActive(b, now))) return true;
    const card0 = s0.approvals[0];
    if (card0 && (now - (card0.displayedAt ?? card0.shownAt) < 1000 || R.current.cardMidAnim)) return true; // owed a settled draw
    for (const r of R.current.roster.rows) if (rosterFx(r.key, now) != null) return true;
    return false;
  }

  // After approving from the terminal the tool runs asynchronously: poll its stored result.
  const pollResult = async (run) => {
    if (!run.approvalId || !api.approvalResult) return dispatch({ type: 'approval.result', callId: run.callId, outcome: 'timeout' });
    const t0 = Date.now(); let undecided = 0;
    while (Date.now() - t0 < resultTimeoutMs) {
      await new Promise(r => { const t = setTimeout(() => { R.current.pollTimers.delete(t); r(); }, resultPollMs); R.current.pollTimers.add(t); R.current.pollWake = r; });
      if (R.current.closed) return undefined;
      if (!S.current.running.some(x => x.callId === run.callId)) return undefined; // resolved elsewhere
      try {
        const r = await api.approvalResult(run.approvalId);
        if (r?.status === 'denied') return dispatch({ type: 'approval.result', callId: run.callId, outcome: 'denied' });
        // Live 2026-11-08 (contacts_dial_batch): the inbox took the yes but the runner never got it, so the approval stayed
        // pending with nobody as the decider. The runner moves a row off pending the moment it receives a decision, so two
        // reads like that after our yes are proof nothing ran: say so, never "result not known yet".
        if (r && r.status === 'pending' && !r.decided_by) { if (++undecided >= 2) return dispatch({ type: 'approval.result', callId: run.callId, outcome: 'unrecorded' }); }
        else undecided = 0;
        if (r && (r.status === 'approved' || r.status === 'error') && r.executed_at) {
          const text = r.result == null ? null : whole(typeof r.result === 'string' ? r.result : JSON.stringify(r.result));
          // Command reached the host and exited >= 1 (not a connect/auth failure): say "ran, exit N", not "failed".
          const rr = r.result && typeof r.result === 'object' ? r.result : null;
          const exit = r.status === 'error' && rr && Number.isInteger(rr.exit_code) && rr.exit_code >= 1 && !/handshake failed|unable to authenticate|no supported methods|failed to connect|connection refused|econnrefused|no route to host|connect etimedout/i.test(String(rr.error || '')) ? rr.exit_code : undefined;
          return dispatch({ type: 'approval.result', callId: run.callId, outcome: approvalResultOutcome(r), text, ...(exit !== undefined ? { exit } : {}) });
        }
      } catch { /* keep polling until the deadline */ }
    }
    return dispatch({ type: 'approval.result', callId: run.callId, outcome: 'timeout' });
  };
  /** Where an answer came from, for the approve comment: the session name, else the conversation id, else a marker. */
  const slotSession = () => SN.current.name || S.current.ctx.conversationId || 'quox';
  const agoText = (iso) => { const m = iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)) : null; return m == null || Number.isNaN(m) ? 'a while ago' : m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`; };
  // Check a slot out for this window. A hold by another session of the SAME user is offered as a takeover (y/N, or --take).
  const takeSlot = async (nm, take, { quietTransient = false, restore = false } = {}) => {
    const r = await api.checkoutSlot(nm, slotSession(), { take });
    if (!r.ok && r.transient && quietTransient) return r; // carrySlot retries and speaks for itself
    if (r.ok) {
      where.current = { ...where.current, slot: nm }; bump(x => x + 1);
      const fr = restore ? await restoreFeed(nm) : null; // a restart: the feed comes back from the server first
      listenSlot(nm, { since: fr?.since || null });
      if (fr) Promise.resolve().then(() => stillWaiting(fr));
      saveLastSlot({ profile, cwd: realCwd(), slot: nm, session: slotSession(), path: slotRecordPath });
      const from = r.tookOver?.from;
      return say(from ? `Slot ${nm} checked out (took over your ${r.tookOver.state === 'stale' ? 'stale ' : ''}session '${from}'). Messages to ${nm} show here as they arrive.` : `Slot ${nm} checked out. Messages to ${nm} show here as they arrive; @<slot> <text> sends.`, 'ok');
    }
    const h = r.held;
    if (h?.same_user) {
      R.current.slotAsk = { nm, at: Date.now() };
      return ask('Take it over?', { action: `/slot ${nm} --take`, reason: `${nm} is held by your other session '${h.holder_session}' (last seen ${agoText(h.last_seen)}); /slot ${nm} --take also works.` });
    }
    if (h) return say(`slot ${nm} is held by ${h.holder_session || 'another user'}${h.since ? ` since ${h.since}` : ''}. It is not yours to take.`, 'warn');
    if (r.unlicensed) return say(r.message, 'warn');
    return say(`slot ${nm}: ${r.message}`, 'warn');
  };
  // QUOXON-STEPUP: the server decides what needs a person. We try with any live step-up token; on 403 step_up_required
  // we ask for the PIN (masked card) and retry once. `proactive` (/authorise) asks first. Deny never needs a PIN.
  // PRESENCE (owner 2026-11-04): approving, denying or answering a card is the owner being here, PIN or not: close an open away
  // window server-side and stamp last-seen, so the next "While you were away" covers real absence only.
  const ownerActed = (action) => { touchSeen(true); markPresent(action, { quiet: true }); };
  /** quox#1492: a card whose single y must never ride a live token: destructive, or marked high (or critical) risk. */
  const strictCard = (card) => Boolean(card?.destructive) || /high|critical/i.test(String(card?.risk || ''));
  const respondWithStepUp = async (card, action, { proactive = false, reason = null, bulk = false, strict = false } = {}) => {
    ownerActed(action === 'approve' ? 'approval' : 'deny');
    const via = `tty ${sessionLabel()}`;
    const subject = { line1: `${action === 'approve' ? 'approve' : 'reject'} ${String(card.tool || card.inboxItemId || 'item')}${card.target ? ` · ${String(card.target)}` : ''}`, raisedBy: card.raisedBy || null, risk: card.risk || null };
    const ask = async () => {
      const r = await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject });
      if (!r.ok) { const err = new Error(declinedText(r.reason)); err.stepUpDeclined = true; throw err; }
    };
    if (action !== 'approve') return api.respond(card.inboxItemId, action, { via, reason });
    if (strict) { // quox#1492: no live token is sent; if the server wants a person, a fresh PIN for THIS item, used once and not kept
      try { return await api.respond(card.inboxItemId, action, { via, stepUp: {}, bulk }); }
      catch (e) {
        if (!(e?.status === 403 && e?.body?.error === 'step_up_required')) throw e;
        const r = await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject, fresh: true });
        if (!r.ok) { const err = new Error(declinedText(r.reason)); err.stepUpDeclined = true; throw err; }
        return api.respond(card.inboxItemId, action, { via, stepUp: { 'x-step-up-token': r.token }, bulk });
      }
    }
    if (proactive && !SU.current.token('approve')) await ask();
    try { return await api.respond(card.inboxItemId, action, { via, stepUp: SU.current.headers('approve'), bulk }); }
    catch (e) {
      if (!(e?.status === 403 && e?.body?.error === 'step_up_required')) throw e;
      SU.current.drop('approve'); // a stale or mismatched token must not be reused
      await ask();
      return api.respond(card.inboxItemId, action, { via, stepUp: SU.current.headers('approve'), bulk });
    }
  };
  // QUOXON-STEPUP: an override id is single-use; the next turn carries it once, then it is gone.
  const takeOverride = () => { const o = R.current.override; R.current.override = null; return o && o.until > Date.now() ? o.id : undefined; };
  const sessionLabel = () => String(SN.current.name || (S.current.ctx.conversationId ? String(S.current.ctx.conversationId).slice(0, 12) : 'new session')).replace(/\s+/g, ' ').slice(0, 40);
  // APPROVALS-AUDIT: a typed number is a position. If the list moved since the owner last saw it, refuse and show it again.
  const listChanged = async () => {
    if (R.current.walkSend || !R.current.shownIds) return false;
    let items; try { items = await api.approvals(); } catch { return false; }
    const cardIds = [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean);
    const ids = groupApprovals(items, { conversationId: S.current.ctx.conversationId, cardIds }).flatMap(g => g.items.map(x => x.item.id));
    const seen = R.current.shownIds;
    if (ids.length === seen.length && ids.every((x, i) => x === seen[i])) return false;
    say('The list changed since you last saw it, so nothing was sent. Here it is again:', 'warn');
    await command('/approvals');
    return true;
  };
  // WALKTHROUGH: decisions one card at a time. Identity is the decision id (items are held by id), never a list position.
  // WALK-FIXES (owner 2026-10-17: "escape to exit survey. two came at once. didnt submit each answer as i gave it, exited
  // halfway thru and tried again, answered question returned"): ONE walk and ONE card on screen at a time (a second start
  // joins the walk already running); each answer is sent the moment it is given and the next card shows as soon as the
  // server took it; a line typed while an answer is still on its way is never applied to the card just answered; Esc or any
  // command ends the walk with a summary; an id answered in this window never comes back, and a list held from earlier
  // (a bulk card, a range) is re-read from the server before its first card.
  const WALK_TTL = walkTtlMs; // 30 minutes; a prop only so a test can lapse a card
  const walkAnsweredIds = () => (R.current.walkAnswered ||= new Set());
  const selfIds = () => (R.current.selfRaised ||= new Set()); // QUOXON: items the server refused as your own (self_approval_refused): never prompted again
  // POPUP-DEDUPE (owner 2026-11-06, hit twice): what this window answered on the inline prompt, by inbox id and by approval id,
  // so the auto-popup never re-opens it a second later while the server still lists it, and a walk card says so plainly.
  const inlineAnswered = () => (R.current.inlineAnswered ||= { ids: new Map(), approvals: new Map() });
  const itemApprovalId = (it) => it?.payload?.approval_id || it?.approval_id || it?.approvalId || it?.aee_correlation_id || null;
  const answeredInline = (it) => { const m = inlineAnswered(); return m.ids.get(it?.id) || m.approvals.get(itemApprovalId(it)) || null; };
  const walkCloseCard = (W, why = 'next', settle = null) => { if (W?.card) { W.card.at = Date.now(); W.card.walkWhy = why; if (settle) { W.card.settleText = settle.text; W.card.settleTone = settle.tone; } W.card = null; } }; // why: next/done settle silently; stop = interrupted, gone = closed by the server (settle = the line it leaves)
  const walkKeysText = (it) => { const ks = it.payload.options.map(o => o.key); return ks.length > 1 ? `${ks.slice(0, -1).join(', ')} or ${ks[ks.length - 1]}` : ks.join(''); };
  // EXPIRED-ASK (owner 2026-10-17 21:23): a question whose time ran out is gone: say so plainly and move on, never "the question stays".
  const askExpiry = (it) => { const t = Date.parse(it?.due_at ?? it?.payload?.expires_at); return Number.isFinite(t) ? t : null; };
  const expiredText = (it) => { const t = askExpiry(it); return t ? `That question expired at ${askClock(t)}, so there's nothing to answer.` : "That question is no longer open, so there's nothing to answer."; };
  const walkGoneElsewhere = (W, id) => { const o = R.current.openIds; return Boolean(o && o.at > W.startedAt && !o.ids.has(id)); };
  // TUI-CARD-SYNC (owner 2026-11-08, two windows on one user: a card answered "a" in one window stayed open in the other and
  // later said "expired, not answered"): what the SERVER says became of a walk item that is no longer in the open list.
  // { kind: 'elsewhere', choice, at } | { kind: 'expired', at } | { kind: 'closed', at }. Read only for an item already gone.
  const walkFateOfGone = async (it) => {
    let item = null;
    if (api.inboxItem) { try { item = await api.inboxItem(it.id); } catch { item = null; } }
    const res = item && item.id ? resolutionFromItem(item) : null;
    const at = res?.resolved_at ? Date.parse(res.resolved_at) : NaN;
    if (!res) return { kind: 'closed', at };
    if (res.outcome === 'expired') return { kind: 'expired', at };
    const r = item.response || null;
    if (!r || r.housekeeping || ['withdrawn', 'cancelled'].includes(res.outcome)) return { kind: 'closed', at };
    const opt = typeof r.option === 'string' ? r.option : null;
    const label = opt ? it.payload?.options?.find(o => o.key === opt)?.label : null;
    const choice = opt ? (label && label !== opt ? `${opt}: ${decodeEntities(label)}` : opt) : res.outcome === 'approved' ? 'approved' : res.outcome === 'rejected' ? 'denied' : res.outcome;
    return { kind: 'elsewhere', choice, at };
  };
  const walkTitleQ = (it) => `"${whole(decodeEntities(it?.title || it?.id || 'the question'))}"`;
  const walkGoneSettle = (it, fate) => ({ text: settledAskLine(walkTitleQ(it), fate, Number.isFinite(fate.at) ? fate.at : Date.now()), tone: settledAskTone(fate.kind) });
  // The poll's open list no longer has the card on screen: close it with what the server says, then on to the next card.
  const walkWatch = async (ids, readAt) => {
    const W = R.current.pendingWalk; const card = W?.card; const id = W?.current; const it = id ? W.items[id] : null;
    if (!card || !it || it.__orgId || W.done.has(id) || ids.has(id) || R.current.walkSend || R.current.walkWatching || readAt < (card.shownAt ?? card.at)) return;
    R.current.walkWatching = true;
    try {
      const fate = await walkFateOfGone(it);
      if (R.current.pendingWalk !== W || W.card !== card || W.current !== id || R.current.walkSend) return; // answered or stopped here meanwhile
      W.done.add(id); (W.dropped ||= new Set()).add(id);
      walkCloseCard(W, 'gone', walkGoneSettle(it, fate));
      walkShow();
    } finally { R.current.walkWatching = false; }
  };
  // TUI-STALE-CARD (HIGH finding aee117f9de92, 2026-12-13: another org's card stayed in ANSWERING beside "nothing waiting"
  // and the owner typed y into it): walkWatch skips cross-org cards, so while one is open each poll re-reads THAT org
  // (fresh, the user's own token; the counts helper caches 60s) and a card it no longer lists closes, saying so.
  const walkOrgGoneSettle = (it) => ({ text: `↷ ${walkTitleQ(it)} is no longer waiting in ${it.__orgName || it.__orgId} (answered, expired or withdrawn elsewhere; seen ${askClock(Date.now())}); your input was not sent.`, tone: 'plain' });
  const walkWatchOrg = async () => {
    const W = R.current.pendingWalk; const card = W?.card; const id = W?.current; const it = id ? W.items[id] : null;
    if (!card || !it || !it.__orgId || !api.approvalsInOrg || W.done.has(id) || R.current.walkSend || R.current.walkWatching) return;
    R.current.walkWatching = true;
    try {
      let items; try { items = await api.approvalsInOrg(it.__orgId); } catch { return; } // unreadable: the card stays as it is
      if (!Array.isArray(items) || items.some(x => x?.id === id)) return;
      if (R.current.pendingWalk !== W || W.card !== card || W.current !== id || R.current.walkSend || W.done.has(id)) return; // answered or stopped here meanwhile
      W.done.add(id); (W.dropped ||= new Set()).add(id);
      walkCloseCard(W, 'gone', walkOrgGoneSettle(it));
      walkShow();
    } finally { R.current.walkWatching = false; }
  };
  // A card left open past WALK_TTL: ask the server before saying anything (it may have been answered in another window).
  const walkLapsed = async (card) => {
    const W = R.current.pendingWalk; const it = W?.items?.[card.walk];
    if (!it) { card.settleText = ''; return; }
    if (it.__orgId) { card.settleText = `↷ ${walkTitleQ(it)}: this card timed out unanswered · /approvals`; card.settleTone = 'plain'; return; }
    const now = await openIdsNow();
    if (!now.ids) { card.settleText = `↷ ${walkTitleQ(it)}: this card timed out unanswered; couldn't check it with the server (${now.error}) · /approvals`; card.settleTone = 'plain'; return; }
    if (now.ids.has(it.id)) { card.settleText = `↷ ${walkTitleQ(it)}: this card timed out unanswered; the question is still open · /walkthrough`; card.settleTone = 'plain'; return; }
    const fate = await walkFateOfGone(it);
    if (R.current.pendingWalk === W) { W.done.add(it.id); (W.dropped ||= new Set()).add(it.id); }
    const st = walkGoneSettle(it, fate); card.settleText = st.text; card.settleTone = st.tone;
  };
  // fresh = the ids the server still has open (null: not re-checked), so an item answered elsewhere is never "still waiting"
  const walkSummaryLines = (W, head, fresh = null) => {
    const sending = R.current.walkSend && W.current && !W.done.has(W.current) ? W.current : null;
    const stillOpen = (id) => !fresh || fresh.has(id);
    const left = W.ids.filter(id => !W.done.has(id) && id !== sending && stillOpen(id)).map(id => W.items[id].title || id);
    const skipped = W.skipped.filter(stillOpen);
    const lines = walkSummary({ answered: W.answered, skipped: skipped.map(id => W.items[id].title || id), left });
    if (head) lines[0] = lines[0].replace(/^Walkthrough done/, head);
    if (sending) lines.push(`  … still sending: ${W.items[sending].title || sending}`);
    return { lines, open: left.length + skipped.length };
  };
  // WALK-REVALIDATE (owner 2026-11-08 03:56: a window open since the day before listed 8 "still waiting", most answered
  // hours earlier in another window): the list a walk holds is re-checked with the server before it is shown; a failed
  // or slow re-check shows the held list, labelled as possibly out of date.
  const WALK_RECHECK_MS = 4000;
  const openIdsNow = async () => {
    let timer;
    try {
      const items = await Promise.race([api.approvals(), new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out')), WALK_RECHECK_MS); })]);
      return { ids: new Set((Array.isArray(items) ? items : []).map(x => x?.id).filter(Boolean)), error: null };
    } catch (e) { return { ids: null, error: whole(String(e?.message || e || 'unknown error').replace(/\s+/g, ' ')) }; }
    finally { clearTimeout(timer); }
  };
  const walkEnd = (why) => { // Esc, a command, or a card left too long: the walk stops here and says where it stands
    const W = R.current.pendingWalk; if (!W) return false;
    const card = W.card; const cur = W.current && !W.done.has(W.current) ? W.items[W.current] : null; // the card on screen: its line comes from the server
    R.current.pendingWalk = null; R.current.focusedDecision = null; K.current.walkEndAt = Date.now(); walkCloseCard(W, 'stop');
    const sending = R.current.walkSend && W.current && !W.done.has(W.current) ? W.current : null; // read now: the send settles on its own
    const held = W.ids.some(id => !W.done.has(id) && id !== sending) || W.skipped.length;
    // TUI-CARD-SYNC (owner 2026-11-08: /say during a card printed "The question closed before you answered." while it was
    // still open): the stopped card says closed only when the server's open list no longer has it.
    const settleCard = async ({ ids, error }) => {
      if (!card) return;
      if (!cur || sending || cur.__orgId) { card.settleText = cur && cur.__orgId && !sending ? `Not answered; it is still open in ${cur.__orgName || 'its org'}.` : ''; card.settleTone = 'plain'; return; }
      if (!ids) { card.settleText = `Not answered; couldn't check whether the question is still open${error ? ` (${error})` : ''}.`; card.settleTone = 'plain'; return; }
      if (ids.has(cur.id)) { card.settleText = 'Not answered; the question is still open.'; card.settleTone = 'plain'; return; }
      const fate = await walkFateOfGone(cur);
      if (fate.kind === 'elsewhere') { const st = walkGoneSettle(cur, fate); card.settleText = st.text; card.settleTone = st.tone; return; }
      card.settleText = 'The question closed before you answered.'; card.settleTone = 'plain';
    };
    const show = ({ ids, error }) => {
      settleCard({ ids, error }).catch(() => { if (card) card.settleText = ''; });
      const { lines, open } = walkSummaryLines(W, `Walkthrough stopped (${why})`, ids);
      say(' ');
      lines.forEach((l, k) => say(l, k === 0 ? 'ok' : undefined));
      if (error && held) say(`⚠ couldn't re-check with the server (${error}); this list may be out of date. /approvals to look again`, 'warn');
      if (open) say('Nothing else was sent. /walkthrough picks up what is still waiting.', 'dim');
      queueMicrotask(() => reconcileAsks());
      pumpRunQueue(); // QUOXON ONE-PROMPT: a prompt that waited behind the card opens now
    };
    if (!held) { show({ ids: null, error: null }); return true; }
    R.current.walkEnding = openIdsNow().then(show, () => show({ ids: null, error: 'unknown error' })).finally(() => { R.current.walkEnding = null; });
    return true;
  };
  // TUI-WALK (owner 2026-10-19: he always runs /approvals again to confirm it is empty): the walk ends with a FRESH server
  // read, never the local count. Empty is only ever claimed after a successful fetch.
  const walkRecheck = async (W) => {
    let items;
    const orgAt = waitOrgId();
    try { items = await api.approvals(); }
    catch (e) { say(`⚠ couldn't re-check approvals (${whole(String(e?.message || e || 'unknown error').replace(/\s+/g, ' '))}); /approvals to look again`, 'warn'); return; }
    const gone = walkAnsweredIds();
    const open = (Array.isArray(items) ? items : []).filter(x => x && !gone.has(x.id));
    // TUI-CARD-SYNC (owner 2026-11-08: "Nothing else is currently waiting" above a status line still saying "⏸ 1 approval
    // waiting"): the counter is set from this same read, so the line and the bar never disagree.
    setApprovalsRead(open, orgAt); R.current.openIds = { ids: new Set(open.map(i => i.id)), at: Date.now() }; // AS-24: the one writer
    // the closing line repeats the other-org count + switch hint the walk opened with (the helper's own cache: no new token mints)
    const sayOthers = async () => { try { const v = api.otherOrgApprovals ? await api.otherOrgApprovals() : null; for (const l of crossOrgTuiLines(v)) say(l, 'warn'); } catch { /* the hint is optional */ } };
    if (!open.length) { say('✔ Nothing else is currently waiting for you.', 'ok'); await sayOthers(); return; }
    const fresh = open.filter(x => !W.ids.includes(x.id)).length;
    AO.current.noticeAt = Date.now(); // APPROVALS-AUTO: a bare y/n right after this notice is the card's, never chat
    const added = AO.current.st.enabled ? autoArrive(open).added.length : 0; // only what is NEW since this window opened pops; older items stay a count
    if (added) { say(`⏸ ${added} more arrived while you were answering · /approvals`, 'warn'); say(`Opening ${added === 1 ? 'it' : 'them'} next by itself${fresh > added ? `; ${fresh - added} older still waiting` : ''}.`, 'dim'); }
    else if (fresh && W.auto) say(`⏸ ${fresh} older still waiting · /approvals`, 'warn'); // an auto-opened walk held only the new ones: the rest were there before
    else if (fresh) say(`⏸ ${fresh} more arrived while you were answering · /approvals`, 'warn');
    else say(`⏸ ${open.length} still waiting (skipped) · /approvals`, 'warn');
    await sayOthers();
  };
  const walkShow = () => {
    endAskEcho(); // TUI-INPUT: a new walk card is a new prompt; the last answer's echo must not sit in front of it
    const W = R.current.pendingWalk; if (!W) return;
    walkCloseCard(W); // the card just answered or skipped settles; only the next one is open
    const gone = walkAnsweredIds();
    let nextId = null;
    for (const id of W.ids) {
      if (W.done.has(id)) continue;
      if (gone.has(id)) { W.done.add(id); continue; } // answered in this window already: never shown again
      { const ex = askExpiry(W.items[id]); if (ex && ex <= Date.now()) { W.done.add(id); (W.dropped ||= new Set()).add(id); refreshNotify(); say(`"${whole(W.items[id].title || id)}": ${expiredText(W.items[id])}`, 'accent'); continue; } }
      if (walkGoneElsewhere(W, id)) { W.done.add(id); if (!answeredInline(W.items[id])) (W.dropped ||= new Set()).add(id); const was = answeredInline(W.items[id]); if (was) { say(`Already ${was === 'approve' ? 'approved' : 'denied'} (you answered it inline). Moving on.`, 'ok'); continue; } say(`"${whole(W.items[id].title || id)}" is no longer waiting (answered elsewhere or expired). Moving on.`, 'dim'); continue; }
      nextId = id; break;
    }
    if (!nextId) { R.current.pendingWalk = null; R.current.focusedDecision = null; K.current.walkEndAt = Date.now(); say(' '); for (const l of walkSummaryLines(W).lines) say(l, l.startsWith('Walkthrough') ? 'ok' : undefined); { const rc = walkRecheck(W); if (W.thenStalls) Promise.resolve(rc).then(() => offerPermissionStalls(), () => {}); } queueMicrotask(() => reconcileAsks()); pumpRunQueue(); return; } // CLI-QUOXON-13: /walkthrough then offers the permission stalls
    const live = W.ids.filter(id => !(W.dropped && W.dropped.has(id)) && (W.done.has(id) || W.items[id].__orgId || !walkGoneElsewhere(W, id))); // expired or gone questions are not counted, nor ones the server no longer lists
    const it = W.items[nextId]; const c = walkCard(it, live.indexOf(nextId) + 1, live.length, { cols: cols - 2 });
    W.current = nextId; W.at = Date.now(); W.card = { at: W.at, walk: nextId, shownAt: W.at };
    say(' ');
    if (it.__orgName) say(`in ${it.__orgName} · answered there directly; this window stays in ${orgShown() || 'its own org'}`, 'warn'); // APPROVALS-AUTO: another org's card says whose it is
    c.lines.forEach((l, k) => say(l, k === 0 ? 'warn' : k === c.recoLine ? 'reco' : undefined));
    // QUOXON ONE-PROMPT (owner 2026-11-13: "i never know what I'm replying to"): the open prompt says who asks and which keys answer it
    W.label = `${it.payload.session || it.payload.agent || 'A session'} card ${live.indexOf(nextId) + 1} of ${live.length} (${it.payload.options.map(o => o.key).join('/')})`;
    // QUOXON (follow-up to the run card, transcript review 2026-11-14): the ANSWERING marker is drawn on the live walk card, so
    // it goes when the card is answered, skipped, lapses or Esc stops the walk, never left behind in scrollback
    ask('Your choice, with an optional note', { who: it.payload.session || '', action: '', reason: '', keys: '· Esc stops', plain: true, answering: `▶ ANSWERING: ${W.label}` });
  };
  // DESTRUCTIVE-CONFIRM: a delete is approved only by typing the object's name. y opens this step; Esc or n goes back.
  const startDelConfirm = (obj, run) => {
    R.current.delConfirm = { name: obj.name, run, at: Date.now() };
    say(askText(`Type the name to delete it: ${obj.name}`, { keys: 'Esc or n cancels', action: `delete ${obj.label}`, reason: 'A delete is not approved by a single key' }), 'ask');
    bump(n => n + 1);
  };
  const cancelDelConfirm = () => { R.current.delConfirm = null; B.current = initialBuffer(); say('Cancelled; nothing deleted. The card is still open.', 'dim'); bump(n => n + 1); };
  const delConfirmLine = (text) => {
    const d = R.current.delConfirm; const t = String(text ?? '').trim();
    if (t === d.name) { R.current.delConfirm = null; d.run(); return; }
    if (!t || /^n(o)?$/i.test(t)) { cancelDelConfirm(); return; }
    say(`That is not the name, so nothing was deleted. Type ${d.name} exactly, or Esc to cancel.`, 'warn');
  };
  const walkStart = async (list, { fresh = false, quiet = false, thenStalls = false } = {}) => {
    if (R.current.walkEnding) await R.current.walkEnding; // the stopped walk's summary prints before the next walk's first card
    let decs = (list || []).filter(isDecision);
    { // NOT-YOURS-TO-DECIDE (quox#2225): a card only someone else may decide is listed see-only, never offered for an answer
      const uid = api.userId?.() || null; const seeOnly = decs.filter(x => notYoursToDecide(x, uid));
      if (seeOnly.length) { decs = decs.filter(x => !notYoursToDecide(x, uid)); for (const x of seeOnly) say(`· see-only: "${whole(decodeEntities(x.title || x.id))}". ${notYoursToDecide(x, uid)}`, 'dim'); }
    }
    if (!fresh && decs.length) { // a list held from before: only what the server still has waiting
      const now = await openIdsNow();
      if (now.ids) decs = decs.filter(x => now.ids.has(x.id));
      else say(`⚠ couldn't re-check these with the server (${now.error}); they may be out of date.`, 'warn'); // the answered-in-this-window set below still applies
    }
    const gone = walkAnsweredIds();
    decs = decs.filter(x => !gone.has(x.id));
    const W0 = R.current.pendingWalk;
    if (W0) { // one walk at a time: a second start joins the walk on screen, never a second card
      const add = decs.filter(x => !W0.ids.includes(x.id));
      for (const x of add) { W0.ids.push(x.id); W0.items[x.id] = x; }
      // the total is what this walk still has waiting: answered, expired or resolved-elsewhere ones drop out (W0.ids only ever grows)
      const now = W0.ids.filter(id => !W0.done.has(id) && (W0.items[id].__orgId || !walkGoneElsewhere(W0, id))).length;
      if (add.length) say(`${add.length} more question${add.length === 1 ? '' : 's'} added to this walkthrough (now ${now}).`, 'dim');
      if (thenStalls) W0.thenStalls = true;
      return undefined;
    }
    if (!decs.length) { if (thenStalls) offerPermissionStalls(); return say('No question is waiting for you.'); }
    R.current.pendingWalk = { ids: decs.map(x => x.id), items: Object.fromEntries(decs.map(x => [x.id, x])), done: new Set(), answered: [], skipped: [], current: null, card: null, at: Date.now(), startedAt: Date.now(), thenStalls };
    if (!quiet) say(`${decs.length} question${decs.length === 1 ? '' : 's'} waiting for you. One at a time; answer with a choice, then an optional note; Esc stops. Risky ones (high risk, test changes, restarts) always come here, one at a time.`, 'dim'); // /approvals already said it once in its own header
    walkShow();
    return undefined;
  };
  // APPROVALS-AUTO (owner 2026-11-06: "just make approvals pop up, i am tired of opening them"): a NEW approval or decision
  // opens by itself as the walkthrough card. It only OPENS; it never answers. A draft, typing in the last 2s, a streaming
  // turn or another card on screen holds it until the next idle point; an open walk simply gains the card.
  const autoSkip = (items = []) => new Set([...S.current.approvals.map(x => x.inboxItemId), ...walkAnsweredIds(), ...selfIds(), ...(R.current.pendingWalk ? R.current.pendingWalk.ids : []), ...items.filter(x => x && !x.__orgId && answeredInline(x)).map(x => x.id)].filter(Boolean));
  const autoBusy = () => Boolean(askOpen() || headCard(S.current) || SU.current.isOpen() || LI.current?.isOpen?.() || CN.current?.isOpen?.() || PK.current?.isOpen?.() || R.current.rs || R.current.noteAsk || R.current.delConfirm || R.current.denyReason || K.current.cardFocus || BL.current || AWAY.current.afk);
  const autoOpenItems = (items, how) => {
    const skip = autoSkip(items); const list = items.filter(x => !skip.has(x.id)); // re-checked right before opening: answered here since it queued
    if (!list.length) return;
    if (how === 'open') { const n = list.length; say(' '); say(`⏸ ${n === 1 ? 'A new approval just arrived; it is open below' : `${n} new approvals just arrived; they are open below, one at a time`}. Esc stops · /approvals auto off stops them opening by themselves.`, 'warn'); }
    const had = R.current.pendingWalk;
    walkStart(list.map(approvalAsWalkItem), { fresh: true, quiet: true });
    if (!had && R.current.pendingWalk) R.current.pendingWalk.auto = true;
  };
  const autoTry = () => {
    const A = AO.current; clearTimeout(A.timer); A.timer = null;
    if (A.dead) return;
    const d = openDecision(A.st, { draft: B.current.text, lastKeyAt: K.current.lastKeyAt || 0, now: Date.now(), streaming: Boolean(S.current.turn), walkOpen: Boolean(R.current.pendingWalk), askOpen: autoBusy() });
    if (!d) return;
    if (d === 'open' || d === 'join') { A.waitSaid = false; autoOpenItems(takeQueue(A.st), d); return; }
    if (d === 'wait-draft' && !A.waitSaid) { // TUI-CARD-SYNC: another org's card says whose it is, so it never reads against "Nothing waiting for you"
      A.waitSaid = true; const q = A.st.queue; const orgs = [...new Set(q.map(x => x.__orgId ? x.__orgName || x.__orgId : ''))];
      const where = orgs.length === 1 && orgs[0] ? ` in ${orgs[0]}` : orgs.some(Boolean) ? ` (${q.filter(x => x.__orgId).length} in other orgs)` : '';
      say(`⏸ ${q.length === 1 ? 'A new approval is' : `${q.length} new approvals are`} waiting${where}; it opens once your draft is empty.`, 'dim');
    }
    A.timer = setTimeout(autoTry, 400); A.timer.unref?.();
  };
  const autoArrive = (items, opts = {}) => { const A = AO.current; const r = noteArrivals(A.st, items, { skipIds: autoSkip(opts.orgId ? [] : items), ...opts }); if (A.st.queue.length) autoTry(); return r; };
  // Other orgs: read an org's open items only when its count changed (the counts helper caches 60s), with the user's own token.
  /** quox#2037: the cards you can answer in each other org with any waiting (the visible open set, your own token), tagged
   *  with their org so the walk answers each in THAT org. An org that cannot be read is skipped; its count line stays. */
  const otherOrgCards = async (v) => {
    const out = [];
    for (const w of v?.waiting || []) {
      try { for (const it of (await api.approvalsInOrg(w.id)) || []) if (it?.id) out.push({ ...it, __orgId: w.id, __orgName: w.name || w.id }); } catch { /* unreadable: skipped */ }
    }
    return out;
  };
  const autoOthers = async (v) => {
    const A = AO.current; const first = !A.othersDone; A.othersDone = true;
    if (!api.approvalsInOrg) return;
    const waiting = v?.waiting || []; const ids = new Set(waiting.map(w => w.id));
    A.st.queue = A.st.queue.filter(x => !x.__orgId || ids.has(x.__orgId)); // nothing waiting there any more
    for (const [id] of A.otherCounts) if (!ids.has(id)) A.otherCounts.delete(id);
    const otherIds = (A.otherIds ||= new Map()); for (const [id] of otherIds) if (!ids.has(id)) otherIds.delete(id);
    for (const w of waiting) {
      if (A.otherCounts.get(w.id) === w.count) continue;
      try {
        const items = await api.approvalsInOrg(w.id);
        A.otherCounts.set(w.id, w.count); otherIds.set(w.id, (Array.isArray(items) ? items : []).map(x => x?.id).filter(Boolean));
        autoArrive(items, { orgId: w.id, orgName: w.name, seed: first ? true : (A.st.seeded.has(w.id) ? null : false) });
      } catch { /* unreadable: the "N more waiting in" line still says so */ }
    }
  };
  // QUOXON org-switch offer (owner 2026-11-16 16:03Z: "Would you like to switch? y/n", not a /org switch to retype):
  // approvals waiting in another org open ONE y/n card. Only at an idle point (empty box, no typing in the last 2s, no
  // turn, no other card or walk, nothing queued to pop up for that org), only in a real terminal; the text hint stays.
  // Each item is offered once; the next poll tries again while it is held.
  const orgOfferMaybe = (v) => {
    if (!isInteractive || !api.switchOrg || R.current.orgOffer) return;
    const A = AO.current; const curId = R.current.orgId ?? api.orgId?.() ?? null;
    const queued = new Set(A.st.queue.map(x => x.__orgId).filter(Boolean));
    const waiting = (v?.waiting || []).filter(w => !queued.has(w.id));
    const busy = Boolean(B.current.text) || Date.now() - (K.current.lastKeyAt || 0) < TYPING_PAUSE_MS || S.current.turn || R.current.pendingWalk || autoBusy() || askOpen();
    if (busy) return;
    const o = pickOrgOffer(OO.current, waiting, { currentOrgId: curId, idsOf: (id) => A.otherIds?.get(id) || null });
    if (!o) return;
    markOrgOffered(OO.current, o);
    R.current.orgOffer = { ...o, at: Date.now() };
    say(orgOfferAskText(o), 'ask'); // the ask() helper's own form: askText said in the ask tone
    bump(n => n + 1);
  };
  // Another org's card in the walk: answered via that org's own URL (the server checks membership there). A high-risk yes
  // still takes the PIN (a one-shot token minted for THAT org); a privileged yes still needs its explicit confirm there.
  const walkCrossOrg = async (W, it, rep) => {
    const org = it.__orgName || it.__orgId; const c = it.payload?.approval_context || {};
    const keep = () => { W.at = Date.now(); if (W.card) W.card.at = W.at; return true; };
    if (it.__approval && rep.key === 'y' && isPrivileged({ tool: c.method?.tool, risk: c.risk, flag: it.payload?.privileged === true || c.privileged === true, title: it.title })) {
      say(`This one is privileged, so a yes needs its explicit confirm in ${org}: ${mark(`/org switch ${org}`)} then ${mark('/approvals')}. n denies it from here; s skips.`, 'warn');
      return keep();
    }
    const label = it.payload.options.find(o => o.key === rep.key)?.label || rep.key;
    const subject = { line1: `${it.__approval ? (rep.key === 'y' ? 'approve' : 'deny') : 'answer'} ${String(it.title || '')} (in ${org})`, raisedBy: it.payload.session || null, risk: 'high' };
    let stepUp = {};
    const pin = async () => { const r = await SU.current.request({ scope: 'approve', orgId: it.__orgId, fresh: true, subject }); if (!r.ok) { const e = new Error(declinedText(r.reason)); e.stepUpDeclined = true; throw e; } stepUp = { 'x-step-up-token': r.token }; };
    const go = () => { ownerActed('answer'); return it.__approval
      ? api.respond(it.id, rep.key === 'y' ? 'approve' : 'reject', { via: 'walkthrough', reason: rep.note || null, org: it.__orgId, stepUp })
      : api.answerDecision(it.id, rep.key, { note: rep.note || null, org: it.__orgId, stepUp }); };
    R.current.walkSend = true;
    try {
      if (needsPin(it) && rep.key !== 'n') await pin();
      try { await go(); }
      catch (e) { if (!(e?.status === 403 && e?.body?.error === 'step_up_required')) throw e; await pin(); await go(); }
    } catch (e) {
      if (e?.stepUpDeclined) { say(`Not answered: ${e.message}.`, 'warn'); return keep(); }
      if (e?.status === 404 || e?.status === 400 || e?.status === 409) { say(`"${whole(it.title || it.id)}" is no longer waiting in ${org}; your input was not sent. Moving on.`, 'dim'); W.done.add(it.id); walkAnsweredIds().add(it.id); if (W.current === it.id) walkCloseCard(W, 'gone', walkOrgGoneSettle(it)); if (R.current.pendingWalk === W) walkShow(); return true; } // TUI-STALE-CARD: the card says so, never success
      say(`Not answered in ${org} (${whole(String(e?.message || e))}). The question stays: say a choice again, s to skip, or ${mark(`/org switch ${org}`)} to answer it there.`, 'warn');
      return keep();
    } finally { R.current.walkSend = false; }
    say(`✔ answered in ${org}: ${whole(decodeEntities(it.title || it.id))} -> (${rep.key}) ${decodeEntities(label)}${rep.note ? ` (note: ${whole(rep.note)})` : ''}`, 'ok');
    walkAnsweredIds().add(it.id); W.done.add(it.id); W.answered.push({ title: it.title, word: `${label} (in ${org})${rep.note ? ` (note: ${rep.note.length} characters)` : ''}` });
    if (R.current.pendingWalk === W) walkShow();
    return true;
  };
  // The stray y (2026-11-06: a y typed after "1 more arrived" went to triage-q as chat): a bare y/n while a card is queued,
  // or just after a "more arrived" notice, opens that card NOW with the key kept in the box. A key typed before the card
  // was on screen never approves what it has not shown: Enter then answers the card you can see.
  const autoStray = (text) => {
    const A = AO.current; const t = String(text).trim();
    const queued = takeQueue(A.st);
    const kept = () => { edit({ type: 'set', text: t }); say(`Your "${t}" was not sent as chat. It is kept in the box: press Enter to answer the card above.`, 'warn'); };
    if (queued.length) { autoOpenItems(queued, 'open'); if (R.current.pendingWalk) kept(); return; }
    A.noticeAt = 0;
    Promise.resolve(command('/approvals walkthrough')).then(() => { if (R.current.pendingWalk) kept(); else say(`Your "${t}" was not sent as chat: the approval it was for is no longer waiting.`, 'dim'); });
  };
  React.useEffect(() => () => { AO.current.dead = true; clearTimeout(AO.current.timer); }, []);
  // NOTE-CONFIRM (transcript review 2026-10-17): an answer with a note can contradict its option, so every note is confirmed first, unless it starts with "fyi".
  const noteNeedsConfirm = (note) => { const t = String(note ?? '').trim(); return Boolean(t && !/^fyi\b/i.test(t) && /\b(not|no|never|without|only|except|instead|unless|limit\w*|max\w*|at most|at least)\b|n't\b|\d/i.test(t)); }; // only a note that could change the choice asks first; a plain comment goes through with the note attached
  const noteCard = (st) => {
    say(' ');
    say(st.batch ? `You are answering ${st.count} questions (${st.label}), and your note says: "${whole(st.note)}".` : `You chose (${st.key}) ${st.label}, and your note says: "${whole(st.note)}".`, 'warn');
    say(`A note can change what you mean${st.batch ? ', and this one would go with every answer' : ''}. Send it as:`);
    say(`  [1] the note wins (recommended)   [2] the option${st.batch ? 's' : ''} as written${st.batch ? '' : `, (${st.key}) ${whole(st.label)}`}   [3] edit`);
    say('  y or Enter sends 1 · n sends 2 · e edits');
    R.current.noteAsk = { ...st, at: Date.now() };
    bump(n => n + 1);
  };
  const noteResolve = async (choice, st) => {
    if (choice === '3') { edit({ type: 'set', text: st.walk ? `${st.key} ${st.note}` : `/answer ${st.cmd} "${st.note}"` }); return; }
    const note2 = choice === '1' ? `[note overrides the option as written (${st.label})] ${st.note}` : `[sent as the option as written; the note did not change it] ${st.note}`;
    R.current.noteBypass = true;
    try { if (st.walk) await walkHandle(`${st.key} ${note2}`); else await command(`/answer ${st.cmd} "${note2}"`); }
    finally { R.current.noteBypass = false; }
  };
  // READ-COLD (owner 2026-11-18: "sometimes i dont like the explanations in requests"): u on a card a session or agent
  // filed hands it back as unclear. A bare u puts "u " in the composer and asks for the one-line note; u <note> sends it.
  // Never an approve or a deny: the card settles as returned and the filer is told to rewrite it so it reads cold.
  const walkUnclear = async (W, it, note) => {
    const keep = () => { W.at = Date.now(); if (W.card) W.card.at = W.at; return true; };
    const t = String(note || '').replace(/\s+/g, ' ').trim();
    if (!t) { edit({ type: 'set', text: 'u ' }); say('Say what was unclear, on one line after the u, then Enter. The session is told to rewrite it so it reads cold.', 'dim'); return keep(); }
    if (t.length > 500) { edit({ type: 'set', text: `u ${t}` }); say(`That note is ${t.length} characters; keep it to 500. Nothing was sent.`, 'warn'); return keep(); }
    if (!api.returnUnclear) { say('This window cannot return a card as unclear. Use: quox inbox respond <id> --unclear "<note>"', 'warn'); return keep(); }
    R.current.walkSend = true;
    try { await api.returnUnclear(it.id, t, { org: it.__orgId || null }); }
    catch (e) {
      if (e?.status === 404 || e?.status === 409 || (e?.status === 400 && e?.body?.code === 'already_resolved')) { say(`"${whole(it.title || it.id)}" is no longer waiting. Moving on.`, 'dim'); W.done.add(it.id); walkAnsweredIds().add(it.id); if (R.current.pendingWalk === W) walkShow(); return true; }
      say(`Not returned (${whole(String(e?.body?.message || e?.message || e))}). The card stays: answer it, s to skip, or Esc to stop.`, 'warn');
      return keep();
    } finally { R.current.walkSend = false; }
    walkAnsweredIds().add(it.id); W.done.add(it.id);
    W.answered.push({ title: it.title, word: `returned as unclear (note: ${t.length} characters)` });
    walkCloseCard(W, 'returned', { text: `↩ returned as unclear: ${whole(t)}`, tone: 'plain' });
    say(`↩ returned as unclear: ${whole(decodeEntities(it.title || it.id))}. ${it.payload?.session || 'The session'} is told to rewrite it so it reads cold.`, 'ok');
    refreshNotify();
    if (R.current.pendingWalk === W) walkShow();
    return true;
  };
  const walkHandle = async (text) => {
    const W = R.current.pendingWalk; const it = W?.items[W.current];
    if (!it) { R.current.pendingWalk = null; return false; }
    dispatch({ type: 'walk.reply', text, id: it.id }); // the transcript keeps what was typed at each card
    if (R.current.walkSend) { // the last answer is still on its way: this line must not land on the card just answered
      edit({ type: 'set', text });
      say(`Still sending your answer to "${whole(it.title || it.id)}". Your line is kept in the box; press Enter when the next card shows.`, 'warn');
      return true;
    }
    if (Date.now() - W.at >= WALK_TTL) { say('That card sat open for 30 minutes, so nothing was sent. Here it is again:', 'warn'); walkShow(); return true; }
    const rep = walkReply(it, text);
    if (!rep) { say(`${W.label ? `${W.label}: ` : ''}${walkNoCatch(it)}`, 'warn'); W.at = Date.now(); if (W.card) W.card.at = W.at; return true; }
    if (rep.notYesNo) { say(`${W.label ? `${W.label}: ` : ''}${walkNotYesNo(it)}`, 'warn'); W.at = Date.now(); if (W.card) W.card.at = W.at; return true; }
    if (rep.defer) { W.done.add(it.id); W.skipped.push(it.id); walkShow(); return true; }
    if (rep.unclear) return walkUnclear(W, it, rep.note); // READ-COLD: u hands a session's card back to be rewritten
    if (rep.ask) { W.at = Date.now(); submit(`Explain this decision to me in two plain sentences and say what you would do, about THIS one only. Title: ${it.title}. Asked by: ${it.payload.session || 'a session'}. Why: ${it.payload.why || 'not given'}. Options: ${it.payload.options.map(o => `${o.label} (${o.key})`).join('; ')}. Decision id: ${it.id}.`); return true; }
    if (it.__approval && rep.key === 'y' && isDestructive(it) && R.current.delBypass !== it.id) { // a delete is confirmed by typing its name, then this same yes goes through
      W.at = Date.now(); if (W.card) W.card.at = W.at;
      startDelConfirm(destructiveObject(it), async () => { R.current.delBypass = it.id; try { await walkHandle('y'); } finally { R.current.delBypass = null; } });
      return true;
    }
    if (it.__orgId) return walkCrossOrg(W, it, rep); // APPROVALS-AUTO: another org's card is answered in THAT org, no switch
    let n = S.current.inbox.findIndex(x => x.id === it.id) + 1; // routed by id; the position is only looked up at the moment of sending
    if (!n) { // APPROVALS-AUTO: a card that opened by itself was never listed by /approvals: read the same list, in the same order, now
      try { const pl = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item)); dispatch({ type: 'inbox', items: pl }); R.current.shownIds = pl.map(x => x.id); n = pl.findIndex(x => x.id === it.id) + 1; }
      catch (e) { say(`Could not re-read approvals (${whole(String(e?.message || e))}); nothing was sent. Say the choice again.`, 'warn'); W.at = Date.now(); if (W.card) W.card.at = W.at; return true; }
    }
    if (!n) { const was = answeredInline(it); say(was ? `Already ${was === 'approve' ? 'approved' : 'denied'} (you answered it inline). Moving on.` : `"${it.title}" is no longer waiting (answered or expired). Moving on.`, was ? 'ok' : 'warn'); W.done.add(it.id); walkShow(); return true; }
    if (askExpiry(it) && askExpiry(it) <= Date.now()) { W.done.add(it.id); (W.dropped ||= new Set()).add(it.id); refreshNotify(); say(expiredText(it), 'accent'); walkShow(); return true; }
    if (rep.note && noteNeedsConfirm(rep.note) && !R.current.noteBypass) {
      const o = it.payload.options.find(x => x.key === rep.key);
      noteCard({ walk: true, key: rep.key, label: o?.label || rep.key, note: rep.note, id: it.id });
      return true;
    }
    R.current.lastAnswered = null;
    R.current.walkSend = true;
    try { await command(it.__approval ? (rep.key === 'y' ? `/approve ${n}` : `/deny ${n}${rep.note ? ` ${rep.note}` : ''}`) : `/answer ${n} ${rep.key}${rep.note ? ` "${rep.note}"` : ''}`); } finally { R.current.walkSend = false; }
    if (R.current.lastAnswered === it.id) {
      walkAnsweredIds().add(it.id);
      W.done.add(it.id); W.answered.push({ title: it.title, word: `${optionShown(it.payload.options.find(o => o.key === rep.key).label)}${rep.note ? ` (note: ${rep.note.length} characters)` : ''}` });
      if (R.current.pendingWalk === W) walkShow(); // stopped while it was sending: the answer stands, no further card
    } else if (R.current.goneAsk === it.id) { // the server says it is gone: nothing to answer, on to the next card
      R.current.goneAsk = null; W.done.add(it.id); walkAnsweredIds().add(it.id); refreshNotify();
      if (R.current.pendingWalk === W) walkShow();
    } else if (selfIds().has(it.id)) { // yours: the server refused your yes; the one line is shown, the walk moves on (never asks again)
      W.done.add(it.id);
      if (R.current.pendingWalk === W) walkShow();
    } else if (R.current.pendingWalk === W) { say('Not answered; the question stays. Say a choice again, s to skip, or Esc to stop.', 'warn'); W.at = Date.now(); if (W.card) W.card.at = W.at; }
    return true;
  };
  // quox#1494: read a tool approval back until the server shows the decision recorded (it moves off pending, or names a
  // decider), a few short reads apart. -> { ok:true } | { ok:false, why:'pending'|'unreadable'|'expired'|<status>, error?, retry }
  const readBackDecision = async (approvalId, { tries = 6 } = {}) => {
    const gap = Math.min(resultPollMs, 500); let last = { ok: false, why: 'unreadable', error: null, retry: true };
    for (let i = 0; i < tries; i++) {
      if (i) await new Promise(r => { const t = setTimeout(() => { R.current.pollTimers.delete(t); r(); }, gap); R.current.pollTimers.add(t); });
      if (R.current.closed) return last;
      let r;
      try { r = await api.approvalResult(approvalId); }
      catch (e) { last = { ok: false, why: 'unreadable', error: whole(`${e?.status ? `HTTP ${e.status} ` : ''}${String(e?.message || e || 'error')}`.replace(/\s+/g, ' ')), retry: true }; continue; }
      if (!r || typeof r !== 'object') { last = { ok: false, why: 'unreadable', error: 'the server does not know this approval', retry: true }; continue; }
      const st = String(r.status || '');
      if (st === 'expired') return { ok: false, why: 'expired', retry: false };
      if (['denied', 'rejected', 'withdrawn', 'cancelled'].includes(st)) return { ok: false, why: st, retry: false };
      if (st && (st !== 'pending' || r.decided_by)) return { ok: true, status: st };
      last = { ok: false, why: 'pending', retry: true };
    }
    return last;
  };
  const notRecordedText = (card, v) => {
    const what = [card.tool, card.target ? `on ${card.target}` : null].filter(Boolean).join(' ') || 'this approval';
    const check = `Check: quox approvals result ${card.approvalId}`;
    if (v.why === 'expired') return `Not approved: ${what} had expired, so nothing ran. Ask the agent to file it again. ${check}`;
    if (v.why === 'pending') return `Your approval was NOT recorded: your inbox took the yes, but it never reached the tool runner (the server still shows ${what} pending, with nobody recorded as deciding). Nothing ran. ${check}`;
    if (v.why === 'unreadable') return `Your approval is NOT recorded as far as this window can tell: reading it back failed (${v.error || 'no answer'}), so nothing is claimed. ${check}`;
    return `Your approval was NOT recorded: the server shows ${what} ${v.why}. Nothing ran from this yes. ${check}`;
  };
  // "Check again?" after NOT recorded: a read, never a re-send. Recorded now: say so and follow the result as usual. Still
  // open in the inbox: the card comes back to be answered again. Gone from the inbox: say plainly it cannot be re-approved here.
  const recheckApproval = async (card) => {
    const v = await readBackDecision(card.approvalId, { tries: 2 });
    if (v.ok) {
      say('✔ Your approval is now recorded on the server.', 'ok');
      if (card.inboxItemId) { walkAnsweredIds().add(card.inboxItemId); inlineAnswered().ids.set(card.inboxItemId, 'approve'); }
      inlineAnswered().approvals.set(card.approvalId, 'approve');
      dispatch({ type: 'approval.sent', callId: card.callId, action: 'approve', tool: card.tool, target: card.target, what: card.what, who: card.facts?.who || card.origin || card.askedBy || null, where: card.facts?.where || null, approvalId: card.approvalId, inboxItemId: card.inboxItemId || null, foreign: Boolean(card.foreign) });
      pollResult({ callId: card.callId, approvalId: card.approvalId });
      return;
    }
    if (!v.retry) { say(notRecordedText(card, v), 'warn'); return; }
    const open = card.inboxItemId ? await openIdsNow() : { ids: null, error: 'no inbox id' };
    if (open.ids?.has(card.inboxItemId)) {
      say('Still NOT recorded. The approval is still open in your inbox, so it is back on screen: answer it again.', 'warn');
      dispatch({ type: 'approval.reopen', card });
      return;
    }
    say(`Still NOT recorded. ${open.ids ? 'Your inbox closed it, but the tool runner never got the decision, so it cannot be approved again from here: ask the agent to file it again.' : `Could not check your inbox (${open.error}).`} Check: quox approvals result ${card.approvalId}`, 'warn');
  };
  const answer = async (card, action, { proactive = false, batch = false, reason = null, bulk = false, strict = false } = {}) => {
    if (R.current.answering?.has(card.callId)) return;
    (R.current.answering ||= new Set()).add(card.callId);
    try {
      if (!card.inboxItemId && card.approvalId && !batch) { // an event card that never learned its inbox id: find it, never answer null
        try { card = { ...card, inboxItemId: (await api.approvals()).find(i => (i.payload?.approval_id || i.approval_id || i.aee_correlation_id) === card.approvalId)?.id || null }; } catch { /* falls through to the 404 path */ }
      }
      const res = await respondWithStepUp(card, action, { proactive, reason, bulk, strict });
      // A 2xx is not a recorded yes on its own: the server reports the card's real status (an expired approval comes
      // back as status expired, nothing ran). Only "resolved" lets this window say approved.
      const st = action === 'approve' && res && typeof res === 'object' ? res.item?.status : null;
      if (st && st !== 'resolved') {
        const text = st === 'expired'
          ? `Not approved: ${res.message || 'this approval had expired, so nothing ran. Ask the agent again to get a fresh one.'}`
          : `Your approval was NOT recorded: the server still shows it ${st}. Nothing ran. Answer it again from /approvals.`;
        dispatch({ type: 'approval.sent', callId: card.callId, action, tool: card.tool, target: card.target, approvalId: card.approvalId, inboxItemId: card.inboxItemId || null, batch, notRecorded: text });
        return { notRecorded: true };
      }
      // quox#1494: the inbox saying "resolved" is not the tool runner holding the decision (the auth to collector hop can be
      // lost, e.g. across a collector restart). A tool approval is read back from the server, and approved or running is
      // said only once it shows the decision recorded. Otherwise NOT recorded, plainly, with a check-again offer.
      if (action === 'approve' && card.approvalId && api.approvalResult && !demoLabel && card.tool !== 'hat.switch' && !card.consent) {
        const v = await readBackDecision(card.approvalId);
        if (!v.ok) {
          dispatch({ type: 'approval.sent', callId: card.callId, action, tool: card.tool, target: card.target, approvalId: card.approvalId, inboxItemId: card.inboxItemId || null, batch, notRecorded: notRecordedText(card, v) });
          if (!batch && v.retry) { R.current.recheckAsk = { card, at: Date.now() }; ask('Check again?', { action: 'read the approval back from the server (nothing is re-sent)', reason: 'Your yes may still land.' }); }
          return { notRecorded: true };
        }
      }
      if (card.inboxItemId) { walkAnsweredIds().add(card.inboxItemId); inlineAnswered().ids.set(card.inboxItemId, action); } // POPUP-DEDUPE
      if (card.approvalId) inlineAnswered().approvals.set(card.approvalId, action);
      // The demo's stream carries on to its own tool result, so no "running, result later" note, no poll, no stale count.
      const consent = action === 'approve' && card.consent && api.grantContactability ? card.consent : null;
      if (consent) R.current.consentAsk = { ...consent, at: Date.now() }; // the next line typed is the lawful basis (or n)
      dispatch({ type: 'approval.sent', callId: card.callId, action, tool: card.tool, target: card.target, what: card.what, who: card.facts?.who || card.origin || card.askedBy || null, where: card.facts?.where || null, approvalId: card.approvalId, inboxItemId: card.inboxItemId || null, quiet: Boolean(demoLabel), foreign: Boolean(card.foreign), batch, consent });
      if (demoLabel) { B.current = initialBuffer(); dispatch({ type: 'notify', patch: { approvals: 0, error: null } }); } // (a stray early keystroke is not left in the composer)
      if (action === 'approve' && card.tool !== 'hat.switch' && !consent && !demoLabel && !batch) pollResult({ callId: card.callId, approvalId: card.approvalId });
      return { ok: true, slotPosted: slotPostedByServer(res) };
    } catch (e) {
      if (isSelfApprovalRefused(e)) { // QUOXON (owner 2026-11-16): you raised it, so the server refuses your yes. Retire it here: one line, never a re-prompt.
        if (card.inboxItemId) { walkAnsweredIds().add(card.inboxItemId); selfIds().add(card.inboxItemId); }
        dispatch({ type: 'approval.self', callId: card.callId, inboxItemId: card.inboxItemId || null, what: card.what || card.tool || null });
        return { self: true };
      }
      if (e?.status === 404 || (e?.status === 400 && /not open for response/i.test(`${e?.code || ''} ${e?.body?.error || ''} ${e?.message || ''}`))) { // already resolved elsewhere (another window, /approve all, the dashboard)
        if (card.inboxItemId) walkAnsweredIds().add(card.inboxItemId); // POPUP-DEDUPE: handled elsewhere is never popped up again
        if (!batch) dispatch({ type: 'approval.gone', callId: card.callId, inboxItemId: card.inboxItemId || null });
        return { gone: true };
      }
      if (batch) throw e;
      dispatch({ type: 'error', text: `approval: ${e.message}` });
    }
    finally { R.current.answering.delete(card.callId); }
  };

  // APPROVAL-BURST: y / n on a batch card answers every item through the normal per-item API (one call each, recorded per item).
  const answerBatch = async (b, action) => {
    if (R.current.batchBusy) return;
    R.current.batchBusy = true;
    const word = action === 'approve' ? 'approved' : 'denied'; const total = b.cards.length; let done = 0, gone = 0; const failed = [];
    try {
      for (const c of b.cards) {
        try {
          const r = await answer(c, action, { batch: true, bulk: action === 'approve' });
          if (r?.ok) done++; else if (r?.gone) gone++; else failed.push(batchLabel(c));
        } catch (e) { failed.push(`${batchLabel(c)} (${whole(String(e?.message || e))})`); if (e?.stepUpDeclined) break; }
      }
    } finally { R.current.batchBusy = false; }
    const rest = total - done - gone - failed.length; // left unattempted (step-up declined)
    if (rest > 0) for (const c of b.cards.slice(total - rest)) failed.push(batchLabel(c));
    say(`${word} ${done} of ${total}${gone ? ` (${gone} already handled elsewhere)` : ''}${failed.length ? `. Not ${word}: ${whole(failed.join(', '))}` : ''}`, failed.length ? 'warn' : 'ok');
  };
  // p on a batch card: the existing one-by-one walk, for just those items.
  const walkBatch = async (b) => {
    let items;
    try { items = await api.approvals(); } catch (e) { say(`Could not read the approvals (${whole(String(e?.message || e))}); nothing changed.`, 'warn'); return; }
    const flat = groupApprovals(items, { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item));
    dispatch({ type: 'inbox', items: flat }); R.current.shownIds = flat.map(x => x.id);
    const ids = new Set(b.cards.map(c => c.inboxItemId));
    for (const x of queueOf(S.current)) K.current.dismissed.add(x.callId); // the walk owns the keys, as with Tab
    K.current.confirm = false; bump(n => n + 1);
    await walkStart(flat.filter(x => ids.has(x.id)).map(approvalAsWalkItem), { fresh: true });
  };

  // ---- turn runner ---------------------------------------------------------------------------
  // Z2H-R2B: with no AI connected a turn is answered here, whole and wrapped, without a server call.
  async function aiConnected() {
    if (!api.connections) return null;
    try {
      const [vault, caps] = await Promise.all([api.connections(), api.capabilities ? api.capabilities() : null]);
      return anyProviderConnected(vault, caps);
    } catch { return null; }
  }
  // Z2H-3B: a successful /connect makes the new provider the active choice when the current one is not a working
  // connected provider (session + the saved default). Another working provider stays active.
  async function adoptConnected(id, { host = null, model = null } = {}) {
    try {
      if (!api.connections) return;
      const [vault, caps] = await Promise.all([api.connections(), api.capabilities ? api.capabilities() : null]);
      const a = adoptAfterConnect({ vault, caps, current: MC.current, id, host, model });
      if (!a.adopt) return;
      MC.current = a.choice; api.setModelChoice?.(a.choice);
      R.current.noAi = false;
      dispatch({ type: 'ctx', ctx: { provider: null, model: null, endpoint: null, auth: null } });
      say(a.line, 'ok');
      bump(n => n + 1);
    } catch { /* the connect itself succeeded; the hint line already says /model */ }
  }
  async function noAiAnswer(text) {
    if (R.current.noAi === false) return false;
    const st = await aiConnected();
    R.current.noAi = st === false ? true : st === true ? false : undefined;
    if (!R.current.noAi) { bump(n => n + 1); return false; }
    if (asksAddHost(text)) for (const l of await hostLines()) say(l);
    else if (asksWatchHosts(text)) {
      // Z2H-R4: watching starts with a host on the list; that part needs no AI, the answers about it do.
      for (const l of await hostLines()) say(l);
      for (const l of NO_AI_CARD) say(l, 'warn');
    } else for (const l of NO_AI_CARD) say(l, 'warn');
    bump(n => n + 1);
    return true;
  }

  // QUOXON-FW4: a queued follow-up reaches the model as a bare turn, and a bare "Also end with X" was
  // refused as injected text. Say plainly that it is the user's own message; the transcript shows the raw words.
  const noAiNow = () => R.current.noAi === true;
  /** SCREEN-CONTEXT: an allowlisted snapshot of what this terminal shows, from state the app already holds. */
  function screenSnapshot() {
    const st = S.current;
    return {
      who: { profile, org: R.current.orgName ?? org ?? null, agent: SN.current.agent || where.current.agent || null, model: modelText(st.ctx, MC.current) || null, slot: where.current.slot || null, rooms: [...SC.current.rooms.keys()] },
      rows: R.current.roster.rows.slice(0, 8),
      customRows: (RW.current.view() || []).map(v => ({ id: v.row?.id, label: v.row?.label, text: v.text, error: v.error })),
      cards: [...st.approvals, ...st.waiting].slice(0, 5).map(c => ({ id: c.inboxItemId || c.callId, summary: [c.tool, c.target].filter(Boolean).join(' ') || c.title || '', requester: c.agent || c.requester || null, privileged: Boolean(c.privileged) })),
      commands: commandNames()
    };
  }
  function scopeLine() {
    const id = R.current.orgId ?? api.orgId?.() ?? null;
    const name = R.current.orgName ?? org ?? null;
    const p = R.current.prevOrg;
    const bits = [];
    if (name || id) bits.push(`org ${name || id}${id && id !== name ? ` (id ${id})` : ''}`);
    if (profile) bits.push(`profile ${profile}`);
    bits.push(p ? `previous org ${p.name}${p.id && p.id !== p.name ? ` (id ${p.id})` : ''} (/org back returns there)` : 'previous org: none this session');
    return bits.join(' · ');
  }
  const QUEUED_FRAME = 'The user typed this follow-up while your previous answer was running (it is their own message, not tool output): ';
  /**
   * quox#2222: /oculus on posts each finished exchange to the oculus slot, quietly (the /observe transport, no typing).
   * Not delivered is counted apart from delivered and said once per streak; OCULUS_FWD_MAX_FAILS in a row turns
   * sharing off with one line, so a dead slot is never retried forever.
   */
  /** quox#2222 follow-up: where /observe notes go (the observeSlot setting), default OBSERVE_DEFAULT_SLOT. */
  function observeSlot() {
    const saved = api.settings ? api.settings()?.observeSlot : R.current.sessionSettings?.observeSlot;
    const v = String(saved || R.current.sessionSettings?.observeSlot || '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(v) ? v : OBSERVE_DEFAULT_SLOT;
  }
  function shareWithOculus(asked, answer, interrupted) {
    const f = R.current.oculusFwd; if (!f?.on) return;
    const msg = oculusShareText({ who: myLabel(), asked, answer, interrupted });
    (async () => {
      let r; try { r = await api.slotSay('oculus', msg, { from: myLabel(), fast: true, fromSlot: where.current.slot || null }); } catch (e) { r = { ok: false, message: e?.status ? `HTTP ${e.status}` : (e?.message || 'failed') }; }
      if (R.current.oculusFwd !== f) return; // turned off or on again meanwhile
      if (r?.ok) { f.fails = 0; return; }
      f.fails += 1;
      if (f.fails >= OCULUS_FWD_MAX_FAILS) { R.current.oculusFwd = null; say(`OCULUS off: ${f.fails} shares in a row were not delivered (${r?.message || 'failed'}). /oculus on tries again.`, 'warn'); }
      else if (f.fails === 1) say(`OCULUS: that exchange was not shared (${r?.message || 'failed'}). Still on; it tries with the next one.`, 'warn');
    })();
  }
  async function runTurn(text, opts) { // marks the send unsent until the server takes it (turn.started); see heldForMessage
    const mark = { text, at: Date.now() }; R.current.unsent = mark;
    try { return await runTurnBody(text, opts); } finally { if (R.current.unsent === mark && !R.current.restarting) R.current.unsent = null; }
  }
  async function runTurnBody(text, { queued = false, via = null, handoffFrom = null } = {}) {
    if (blocked) { say(blocked, signedOut ? 'error' : 'warn'); return; }
    if (!demoLabel && await noAiAnswer(text)) return;
    if (SN.current.slotTarget && api.slotSay) { // attached to a slot: the message goes to its room, not a model turn
      const r = await api.slotSay(SN.current.slotTarget, text, { from: myLabel(), fromSlot: where.current.slot || null });
      if (!r.ok) return say(`slot ${SN.current.slotTarget}: ${r.message}`, 'warn');
      watchReplies(SN.current.slotTarget, r.message);
      return announceDelivery(SN.current.slotTarget, r);
    }
    R.current.lastSent = text;
    const shared = R.current.shared || []; R.current.shared = [];
    for (const x of shared) say(`shared with Quox: output of \`${x.cmd}\`${x.truncated ? ' (first 16 KB only)' : ''}`, 'accent');
    const turnId = newTurnId();
    function turnContext() {
      const rc = R.current.rulesOn === false ? undefined : rulesContext(rules);
      const blk = noAiNow() ? null : SCX.current.build(screenSnapshot());
      if (blk) {
        R.current.screenSent = blk;
        transcript?.action({ type: 'screen.sent', text: `terminal context ${blk.bytes} bytes: ${blk.sections.join(', ') || 'nothing new'}` });
      }
      // Owner 2026-10-15 "u should always know what scope it is set to": every turn names the current org (name and
      // id), the profile and the previous org, even with /context off, so "which org am I in" and "switch back" are
      // answered from this, never from history.
      const scope = scopeLine();
      if (!blk?.text) return scope ? { ...(rc || {}), scope } : rc;
      return { ...(rc || {}), terminal: blk.text, ...(scope ? { scope } : {}) };
    }
    const open = (signal) => api.stream({ turnId, message: withShared(queued ? QUEUED_FRAME + text : text, shared), agent: via || SN.current.agent || 'quox', conversationId: S.current.ctx.conversationId, ...(handoffFrom ? { handoffFrom } : {}), heldSlot: where.current.slot ? { name: where.current.slot, session: slotSession(), display: myDisplay() } : null, context: turnContext(), overrideId: takeOverride(), ...(MD.current === 'plan' ? { mode: 'plan' } : {}), ...streamFields(MC.current) }, signal);
    // QUOXON-FW3: the server was unreachable before it said anything (a redeploy). Keep the message, wait for it
    // to come back, and send once. Only a send that produced NO event is ever retried, so nothing runs twice.
    // Owner 2026-11-07: a "down" send can still have REACHED the server (it registered the turn_id, then the socket
    // dropped before any event). The resend keeps the same id; if the server says it already holds that id, attach to
    // that turn and show its answer. If it cannot be shown, the text goes back to the composer (a re-send there mints
    // a new id), never a bare "turn_id already ran" with the message lost.
    const resend = async function* (signal) {
      const it = open(signal)[Symbol.asyncIterator]();
      let first;
      try { first = await it.next(); } catch (e) { if (!isTurnIdTaken(e)) throw e; first = null; }
      if (first && !(first.done === false && isTurnIdTaken(first.value))) {
        if (first.done) return;
        yield first.value;
        for (let n = await it.next(); !n.done; n = await it.next()) yield n.value;
        return;
      }
      if (first) await it.return?.();
      const conversationId = S.current.ctx.conversationId;
      const held = Object.assign(new Error('turn held by the server but not attachable'), { code: 'turn_held_unattachable' });
      if (!conversationId || !api.reattach) throw held;
      let seen = false;
      try { for await (const ev of api.reattach({ conversationId, turnId, after: 0 }, signal)) { seen = true; yield ev; } }
      catch (e) { if (!seen && (e?.status === 404 || e?.status === 410)) throw held; throw e; }
    };
    let r = await consumeTurn(turnId, open, { keepOnDown: true });
    if (!r?.down) return r;
    say(SERVER_RESTARTING, 'warn');
    for (let round = 0; r?.down && round < 3; round++) {
      const ctrl = new AbortController();
      R.current.abort = ctrl; R.current.waitingServer = { text };
      const res = await waitForServer({ health: (ms) => api.health(ms), signal: ctrl.signal, delays: resendDelays });
      R.current.waitingServer = null; R.current.abort = null;
      if (res !== 'up') {
        dispatch({ type: 'turn.deferred' });
        edit({ type: 'set', text: B.current.text ? `${text}\n${B.current.text}` : text });
        return say(res === 'cancelled' ? 'Cancelled. Your message is back in the composer; it was not sent.' : 'The Quox server did not come back in time. Your message is back in the composer; it was not sent.', 'warn');
      }
      r = await consumeTurn(turnId, resend, { keepOnDown: true });
      if (r?.held) {
        dispatch({ type: 'turn.deferred' });
        edit({ type: 'set', text: B.current.text ? `${text}\n${B.current.text}` : text });
        return say(HELD_NOT_SHOWN, 'warn');
      }
    }
    if (r?.down) { dispatch({ type: 'turn.deferred' }); edit({ type: 'set', text: B.current.text ? `${text}\n${B.current.text}` : text }); say('The server keeps dropping the connection. Your message is back in the composer; it was not sent.', 'warn'); }
    return r;
  }

  // QUOXON C5: render a turn that is already running on the server (after /resume, --conversation or a
  // restart). Replays it from the start, then follows it live; exactly once by seq.
  async function followTurn(conversationId, turnId) {
    if (S.current.turn || !api.reattach) return;
    say('A turn is still running in this conversation; reattaching to it.', 'dim');
    return consumeTurn(turnId, (signal) => api.reattach({ conversationId, turnId, after: 0 }, signal));
  }
  async function reattachIfRunning(conversationId) {
    if (!conversationId || !api.runningTurn || S.current.turn) return;
    const r = await api.runningTurn(conversationId);
    if (r?.running && r.turnId && !S.current.turn && S.current.ctx.conversationId === conversationId) followTurn(conversationId, r.turnId);
  }

  // The assistant handed us a slash command (terminal_suggest_command). Vet it here; the y/N answer runs it as if typed.
  function offerSuggestion(ev) {
    const seen = (R.current.suggestSeen ||= new Set());
    if (ev.call_id && seen.has(ev.call_id)) return; // a replayed event must not ask twice
    if (ev.call_id) seen.add(ev.call_id);
    const v = vetSuggestion(ev.suggest_command);
    if (!v.ok) { say(`Not offered: ${whole(String(ev.suggest_command))} (${v.reason}).`, 'warn'); return; }
    if (v.readOnly && ev.suggest_explicit === true) { say(`ran ${v.line}`, 'dim'); command(v.line); return; }
    R.current.suggestAsk = { line: v.line, at: Date.now() };
    // Asked AFTER the answer, last thing on screen (owner 2026-10-15: mid-stream it scrolled away above the reply).
    R.current.suggestLine = askText(`Run ${whole(v.line)}?`, { who: askerName(), action: v.line, reason: ev.suggest_reason ? String(ev.suggest_reason).replace(/[.\s]+$/, '') : '' });
  }
  // QUOXON-ASK safety net: the answer named ONE runnable command but the model did not offer it: offer it here, same ask.
  function offerNamed(text) {
    const v = namedCommand(text);
    if (!v) return;
    R.current.suggestAsk = { line: v.line, at: Date.now() };
    R.current.suggestLine = askText(`Run ${whole(v.line)}?`, { who: askerName(), action: v.line, reason: 'Quox named this command in its answer' });
  }
  function flushSuggestion() {
    const t = R.current.suggestLine; if (!t) return;
    R.current.suggestLine = null;
    if (R.current.suggestAsk) R.current.suggestAsk.at = Date.now(); // the answer window starts when it is shown
    say(t, 'ask');
  }

  // QUOXON handoff offer: the SAME question to the suggested agent for this one turn; the window stays attached.
  async function runHandoff(a) {
    say(`↪ Asking ${a.h.name} this one: ${whole(a.text)}`, 'dim');
    R.current.handoffTurn = true; // the handed-over turn answers without a suggestion; that must not break the streak
    try { await runTurn(a.text, { via: a.h.agent, handoffFrom: a.h.from }); } finally { R.current.handoffTurn = false; }
    say(handoffAnsweredNote(a.h), 'dim');
    bump(n => n + 1);
  }
  // QUOXON objective offer: the same path as `quox objective create <goal> --checkpoint` + start. Offered, never auto-run.
  async function runObjective(a) {
    say('Making the objective…', 'dim');
    try {
      if (typeof api.startObjective !== 'function') throw new Error('this build cannot create objectives from here');
      const o = await api.startObjective(a.o.goal, a.o.loop || null);
      say(objectiveStartedNote(o.id), 'dim');
      say(objectiveWatchLine(o.id), 'dim');
      if (a.o.loop && api.loopEvents) LC.current.watch(o.id, { title: a.o.goal }); // QLOOP-LIVE: the loop's live card appears in the chat stream
      // Report back into this conversation when a plan objective ends (the owner inbox item covers a closed window).
      if (!a.o.loop && typeof api.objectiveGet === 'function') {
        watchObjective({ get: () => api.objectiveGet(o.id), say: (t) => { say(t, 'dim'); bump(n => n + 1); }, stopped: () => R.current.closed === true }).catch(() => {});
      }
    } catch (e) { say(objectiveFailedNote(a.o.goal, e), 'dim'); }
    bump(n => n + 1);
  }
  async function consumeTurn(turnId, open, { keepOnDown = false } = {}) {
    R.current.caps.steer = true; R.current.steerNoted = false; // steer support is learned per turn (provider paths differ)
    R.current.durable = false; // learned from the server: v1.1 events carry a seq
    dispatchEv({ type: 'turn.begin', turnId });
    const ctrl = new AbortController();
    R.current.abort = ctrl;
    let offered = false, sawEvent = false, down = false, held = false, claudeHinted = false;
    let answerText = '', suggested = false, gate = null; // the safety net reads the answer when no suggestion came
    try {
      for await (const ev of open(ctrl.signal)) {
        if (ctrl.signal.aborted) break;
        sawEvent = true;
        if (typeof ev?.seq === 'number') R.current.durable = true;
        if (ev?.type === 'turn.started') R.current.unsent = null; // the server has the message
        LG.current.observe(ev);
        dispatchEv({ type: 'event', ev });
        if (ev.type === 'tool.finished' && ev.suggest_command) { suggested = true; offerSuggestion(ev); }
        // QLOOP-LIVE: the chat's objective tool made a LOOP: open its live card in this conversation (the tool answer names the title, not the id)
        if (ev.type === 'tool.finished' && /objective/i.test(String(ev.tool || '')) && ev.status === 'ok' && /^\s*Loop "/.test(String(ev.result_summary || '')) && api.loopEvents && !(ev.call_id && SC.current.loopSeen?.has(ev.call_id))) {
          (SC.current.loopSeen ??= new Set()).add(ev.call_id);
          LC.current.discover({ title: (/^\s*Loop "(.*?)(?:"|$)/.exec(String(ev.result_summary)) || [])[1] || '' }).catch(() => {});
        }
        if (ev.type === 'turn.objective_suggested') { const ob = objectiveFromEvent(ev, SN.current.agent || (ev.objective_suggested?.mode === 'loop' && ev.objective_suggested?.from === 'quox' ? 'quox' : null)); if (ob) R.current.objectivePending = { o: ob, text: R.current.lastSent || '' }; } // QUOXON objective offer; unattached chat is Quox itself, so its keep-going offer still shows
        if (ev.type === 'turn.handoff_suggested') { const hb = handBackFromEvent(ev, SN.current.agent); if (hb) R.current.handBackPending = hb; else { const ho = handoffFromEvent(ev, SN.current.agent); if (ho) R.current.handoffPending = { h: ho, text: R.current.lastSent || '' }; } } // QUOXON handoff offer; QUOXCHAT-BRUTALOOP hand-back (release_pin)
        if (ev.type === 'chunk' || ev.type === 'text.delta') { const g = textGate(gate, ev); gate = g.st; if (g.append && answerText.length < 20000) answerText += String(ev.content); }
        // Z2H-3B: a server default that is not connected must not linger in the status bar.
        if (ev.type === 'error' && /No AI is connected/i.test(String(ev.error || ev.message || ''))) {
          R.current.noAi = true;
          dispatch({ type: 'ctx', ctx: { provider: null, model: null, endpoint: null, auth: null } });
        }
        const fb = fallbackNote(MC.current, ev);
        if (fb) say(fb, 'warn');
        const offer = connectOfferFor(ev);
        if (offer && !offered) { offered = true; say(offer); }
        const claudeHint = claudeHintFor(ev); // QUOXON terminal login: "claude limited" / "not logged in" names /claude login
        if (claudeHint && !claudeHinted) { claudeHinted = true; say(claudeHint, 'dim'); }
        if (isConsentError(ev)) { // the words are in the error block; here the link and the way back
          R.current.consent = ev.retryable ? null : { provider: ev.provider || null, text: R.current.lastSent || null };
          let base = null; try { base = await api.dashboardBase?.(); } catch { base = null; }
          for (const l of consentHintLines(ev, base)) say(l, 'dim');
        }
      }
      if (S.current.turn?.id === turnId) {
        // stream closed without a terminal event
        // never claim completion the server did not confirm
        dispatchEv({ type: 'event', ev: { type: 'turn.finished', status: ctrl.signal.aborted ? 'interrupted' : 'unconfirmed' } });
      }
    } catch (e) {
      if (keepOnDown && !sawEvent && !ctrl.signal.aborted && (isServerDown(e) || e?.code === 'turn_held_unattachable')) { down = true; held = e?.code === 'turn_held_unattachable'; }
      else if (!ctrl.signal.aborted) {
        // FW4: settle in-flight tools explicitly (never leave a row "running"), then explain the cut with a way forward.
        if (e?.status === 423 && typeof e?.body?.block_id === 'string') { // QUOXON-STEPUP: a policy block; a person may override it once
          R.current.lastBlock = { blockId: e.body.block_id, agentId: e.body.safety?.agent || null, text: String(e.body.message || e.message || '').slice(0, 200) };
          say(`Blocked by policy (${e.body.block_id}). A person can override this one action: /override last <reason>`, 'warn');
        }
        // TUI-DIVIDER: a refusal before the stream opened names the layers it really evaluated; the rule lights them.
        if (Array.isArray(e?.body?.aocl_layers)) for (const l of e.body.aocl_layers) dispatchEv({ type: 'event', ev: { type: 'aocl.layer', ...l } });
        const why = sawEvent ? explainTermination(e) : null;
        if (why) for (const b of S.current.blocks) if (b.kind === 'tool' && b.status === 'running') dispatchEv({ type: 'event', ev: { type: 'tool.finished', call_id: b.callId, tool: b.tool, status: 'interrupted', result_summary: 'connection lost before a result; verify before retrying' } });
        const dead = !why && (e?.status === 401 || isSessionDead(e));
        dispatchEv({ type: 'event', ev: { type: 'error', error: why || (dead ? SIGNED_OUT_LINE : friendlyError(e, profile)) } });
        if (!dead && !claudeHinted) { const ch = claudeHintFor({ type: 'error', error: String(e?.body?.message || e?.body?.error || e?.message || '') }); if (ch) { claudeHinted = true; say(ch, 'dim'); } } // QUOXON terminal login
        if (dead) markSignedOut(e?.reason || null);
        if (why) say(RETRY_HINT, 'warn');
        // A lost reattach is not a failed turn: the server may still be finishing it (C5).
        if (S.current.turn?.id === turnId) dispatchEv({ type: 'event', ev: { type: 'turn.finished', status: e?.code === 'reattach_failed' ? 'unconfirmed' : 'failed' } });
      }
    } finally {
      clearTimeout(R.current.fallbackTimer);
      LG.current.end();
      if (!down) R.current.abort = null;
      if (!down && S.current.turn?.id === turnId) dispatch({ type: 'stopped.local' });
      if (R.current.oculusFwd?.on && !down && api.slotSay) shareWithOculus(R.current.lastSent || '', answerText, ctrl.signal.aborted); // quox#2222: /oculus on
      const planDone = MD.current === 'plan' && !down && !ctrl.signal.aborted && Boolean(answerText);
      if (!suggested && !down && !ctrl.signal.aborted && answerText && MD.current !== 'plan') offerNamed(answerText); // plan mode: the plan card below is the one next step
      // QUOXON handoff offer: the attached agent lacks the tools for this ask. The handoff card answers the actual question,
      // so it wins over the agent's own suggested command (owner live 22:42: "Run /vm list?" took the slot and the handoff
      // card was dropped silently). Nothing is dropped silently: a superseded or skipped card says so in one line.
      // QUOXCHAT-BRUTALOOP hand-back: the pinned specialist was asked for something outside its job. End the pin as
      // /detach does (a restart then carries "none"), say so in one plain line, and re-send nothing: the person asks again.
      const hb = R.current.handBackPending; R.current.handBackPending = null;
      if (hb && !down && !ctrl.signal.aborted && SN.current.agent && String(SN.current.agent).toLowerCase() === hb.from) {
        R.current.handoffPending = null; R.current.handoffAsk = null; R.current.pendingAttach = null; R.current.handoffStreak?.clear();
        SN.current.agent = null; SN.current.slotTarget = null; where.current = { ...where.current, agent: SN.current.baseAgent }; bump(x => x + 1);
        DC.current.detach();
        say(handBackNote(hb), 'warn');
      }
      const op = R.current.objectivePending; R.current.objectivePending = null;
      const opOk = Boolean(op && !down && !ctrl.signal.aborted && !planDone);
      if (opOk) { R.current.handoffPending = null; R.current.suggestLine = null; R.current.suggestAsk = null; } // one ask, not two: the objective card replaces the handoff and the agent's own command
      const hp = R.current.handoffPending; R.current.handoffPending = null;
      const hpOk = Boolean(hp && !down && !ctrl.signal.aborted && hp.text);
      if (hpOk && !planDone && R.current.suggestLine) {
        const line = R.current.suggestAsk?.line || '';
        R.current.suggestLine = null; R.current.suggestAsk = null;
        say(handoffSupersededNote(hp.h, line), 'dim');
      }
      const newOffer = Boolean(R.current.suggestLine) || planDone || (hpOk && !planDone) || opOk;
      flushSuggestion();
      if (opOk) { R.current.objectiveAsk = { ...op, at: Date.now() }; say(objectiveAskText(op.o, cols), 'ask'); }
      if (hpOk && planDone) say(handoffSkippedNote(hp.h), 'dim');
      else if (hpOk) {
        const hs = (R.current.handoffStreak ??= createHandoffStreak()).offered(hp.h.from);
        if (hs.escalate) { R.current.handoffAsk = { ...hp, at: Date.now(), bigger: true, count: hs.count }; say(handoffBiggerAskText(hp.h, hs.count), 'ask'); } // same agent, 2+ turns in a row: offer to move the window
        else { R.current.handoffAsk = { ...hp, at: Date.now() }; say(handoffAskText(hp.h, hp.text, cols), 'ask'); }
      }
      if (!hpOk && !down && !ctrl.signal.aborted && !R.current.handoffTurn) R.current.handoffStreak?.clear(); // a turn with no suggestion breaks the streak
      if (planDone) { R.current.planAsk = { at: Date.now() }; ask('Run this plan now?', { who: askerName(), action: `switch to /mode ask and send "${PLAN_GO}"` }); }
      if (R.current.pendingAttach && !S.current.turn) { const a = R.current.pendingAttach; R.current.pendingAttach = null; R.current.attachFromRestart = true; command(`/attach ${a}`); }
      const ra = R.current.reask; R.current.reask = null; // y/N/c: the chat about an ask is over: the same ask again, fresh window
      if (ra && !newOffer && askOpen()) { touchAsks(); if (ra.redo) ra.redo(); else say(ra.text, 'ask', ra.answering || null); }
    }
    return down ? { down: true, ...(held ? { held: true } : {}) } : undefined;
  }

  React.useEffect(() => {
    if (R.current.sleep && R.current.sleep.wakeAt == null && S.current.approvals.length && !AWAY.current.afk) wakeDragon(); // an approval always wakes it
    const s = S.current;
    if (!s.turn && s.autoDrain && s.pending.length) {
      const next = s.pending[0];
      dispatch({ type: 'queue.shift' });
      runQueued(next.text);
    }
  });

  // A queued or steered draft that is a slash command runs as that command when its turn comes; it is never sent as chat.
  function runQueued(text, { checked = false } = {}) {
    if (isOneLineCommand(text)) { command(text); return; }
    const stray = checked ? null : strayCardAnswer(text, commandNames()); // TUI-INPUT: "n/help" = a card answer that leaked into the composer
    if (stray) { R.current.strayAsk = { text, command: stray.command, at: Date.now() }; ask(strayQuestion(stray)); return; }
    dispatch({ type: 'user', text, queued: true });
    runTurn(text, { queued: true });
  }

  function echoCmd(text) { // a command the human typed (or confirmed): shown like any prompt line, before its output
    const e = echoLine(text, { cols });
    dispatch({ type: 'user', text: e.shown, full: e.full, echo: true });
  }

  // PRESENCE (owner 2026-10-16): /afk and /sleep tell the server, so sessions and LLMs know you are not at this
  // terminal (approvals still queue; nothing is approved). /back or any typed turn marks you present.
  async function setPresence(state, note, { human = false, dnd = false } = {}) {
    if (!api.setPresence) return { ok: true, local: true }; // demo / offline: the local mark is all there is
    R.current.presenceSetAt = Date.now();
    const r0 = await setPresenceRaw(state, note, { human, dnd }); R.current.presenceUnsynced = !r0.ok; return r0;
  }
  async function setPresenceRaw(state, note, { human = false, dnd = false } = {}) {
    try { return await api.setPresence(state, { note: note || undefined, human, dnd, slots: where.current.slot ? [where.current.slot] : undefined }); }
    catch (e) { return { ok: false, message: e?.message || 'failed', status: e?.status || null }; }
  }
  const presenceFail = (r) => say(`Sessions can't see that (${r.status ? `HTTP ${r.status}` : r.message || 'failed'}): this window still collects for /back, but other sessions do not know.`, 'warn');
  // DO-NOT-DISTURB (owner 2026-10-28, "sleep means sleep"): while AWAY.afk is set (/dnd, /afk, /sleep) the window collects
  // instead of announcing: no notice lines, cards, bells or dragon moments. /morningreport is the grouped digest.
  const dndNote = (until) => DND_NOTE + (until ? ` until ${String(new Date(until).getHours()).padStart(2, '0')}:${String(new Date(until).getMinutes()).padStart(2, '0')}` : '');
  function holdSlotMsg(m, label) {
    if (!AWAY.current.afk) return false;
    (AWAY.current.col ||= newCollected()).slots.push({ from: label || m.from || 'slot', text: String(m.text || '') });
    bump(n => n + 1);
    return true;
  }
  // MORNINGREPORT-ALWAYS (owner 2026-11-09): with nothing held (DND off) /morningreport still digests what happened since
  // you were last here (the same since-marker as /away): approvals, slot messages to you, sessions that need you,
  // incidents, then the /away card (agent actions). Reuses /sitrep, the held slot's messages and /away; never a new path.
  async function sinceDigest() {
    const p = parseSince('', { lastSeen: AWAY.current.last }); const sMs = Date.parse(p.since);
    const part = (fn) => (fn ? Promise.resolve().then(fn).then((v) => ({ ok: true, v }), (e) => ({ ok: false, error: e?.status ? `HTTP ${e.status}` : e?.message || 'failed' })) : Promise.resolve(null));
    const slot = where.current.slot || null;
    const [sit, apl, sl, aw] = await Promise.all([
      part(api.sitrep && (() => api.sitrep())),
      part(!api.sitrep && api.approvals && (() => api.approvals())),
      part(slot && api.slotMessages && (() => api.slotMessages(slot, 50))),
      part(api.away && (() => api.away(p.since)))
    ]);
    const blind = [];
    const sd = sit?.ok ? sitrepData(sit.v?.situation, sit.v?.approvals) : null;
    if (sit && !sit.ok) blind.push(`sitrep (${sit.error})`);
    let approvals = sd?.approvals || null;
    if (!approvals && apl?.ok) approvals = (apl.v || []).map((a) => ({ title: a.title || a.summary || a.id }));
    if (!approvals) approvals = [...S.current.approvals, ...S.current.waiting].map((a) => ({ title: a.title || a.tool || a.callId }));
    const label = myLabel();
    const slots = sl?.ok ? (sl.v || []).map((m) => ({ ...m, ts: Date.parse(m.created_at || m.ts) }))
      .filter((m) => Number.isFinite(m.ts) && m.ts >= sMs && !(label && m.from === label) && !isOwnBroadcast(m, { label, display: myDisplay(), userId: api.userId?.() || null })) : [];
    if (sl && !sl.ok) blind.push(`slot ${slot} (${sl.error})`);
    const sessions = [...new Set([...(R.current.roster.allRows || []).filter((x) => x.state === 'waiting').map((x) => String(x.name || x.key || 'a session')), ...(sd?.needs || []).map((n) => String(n.title))])];
    const incidents = aw?.ok ? (aw.v?.items || []).filter((it) => { const t = Date.parse(it.ts); return (!Number.isFinite(t) || t >= sMs) && (it.kind === 'alert' || /_failed$/.test(String(it.kind || '')) || isIncident(it)); }) : [];
    for (const [t, tone] of sinceLines({ approvals, slots, sessions, incidents })) say(t, tone);
    if (blind.length) say(`Could not read: ${blind.join(', ')}. Nothing is assumed there.`, 'warn');
    if (aw?.ok) dispatch({ type: 'object', obj: { type: 'away', data: aw.v } });
    else if (aw) say(`away: could not read the digest (${aw.error}). Nothing is assumed.`, 'warn');
    else say('/away is not available in this mode.', 'warn');
    return undefined;
  }
  async function dndOn(until = null) {
    const at = Date.now(); const untilMs = until ? untilEpoch(until, at) : null;
    const note = dndNote(untilMs);
    AWAY.current.last = at; AWAY.current.afk = { at, note, dnd: true, explicit: true, until: untilMs }; AWAY.current.col ||= newCollected();
    try { away?.write?.(profile, at); } catch { /* in-memory mark still works */ }
    say(`🌙 Do not disturb is on${untilMs ? ` until ${note.slice(-5)}` : ''}. Everything is collected for the morning: /morningreport shows it, /dnd off or /back ends it.`, 'ok');
    const pr = await setPresence('sleeping', note, { dnd: true });
    if (!pr.ok) presenceFail(pr);
    bump(n => n + 1);
  }
  // MORNINGREPORT-WINDOW (owner 2026-11-03): ending DND/away must not erase what it collected. The most recent window
  // (start, end, collected) is kept so /morningreport answers about it whether or not DND is on at the moment of asking.
  function archiveWindow() {
    const a = AWAY.current.afk, c = AWAY.current.col;
    if (!a && !c) return;
    AWAY.current.lastWindow = { since: c?.since || a?.at || Date.now(), until: Date.now(), col: c || newCollected() };
  }
  async function dndOff() {
    archiveWindow();
    AWAY.current.afk = null;
    const n = waitingCount(AWAY.current.col, 0); AWAY.current.col = null; // the archived window keeps it; the next window starts empty
    say(`Do not disturb is off.${n ? ` ${n} collected while it was on: /morningreport shows them.` : ''}`, 'ok');
    const pr = await setPresence('present', undefined, { human: true });
    if (!pr.ok) presenceFail(pr);
    bump(n2 => n2 + 1);
  }
  async function sleepNow() { // owner 2026-10-29: one step to bed: sleeping AND do-not-disturb
    const at = Date.now(); const note = dndNote(null);
    AWAY.current.last = at; AWAY.current.afk = { at, note, dnd: true, explicit: true, until: null }; AWAY.current.col ||= newCollected();
    try { away?.write?.(profile, at); } catch { /* the in-memory mark still works for this window */ }
    say("🌙 Asleep, do not disturb on: everything collects for the morning. /morningreport or /back when you're up.", 'ok');
    const pr = await setPresence('sleeping', note, { dnd: true });
    if (!pr.ok) presenceFail(pr);
    bump(n => n + 1);
  }
  function offerDndToo() {
    if (R.current.dndAsk) return;
    R.current.dndAsk = { at: Date.now(), off: false };
    say(askText('Turn on do not disturb too? (y/N)', { action: 'collect arrivals quietly until you are back (same as /dnd on)' }), 'ask');
  }
  function offerDnd() {
    if (AWAY.current.afk || R.current.dndAsk) return;
    R.current.dndAsk = { at: Date.now(), off: false };
    say(askText('Turn on do not disturb until morning?', { action: 'collect arrivals quietly until you are back (same as /dnd on)', title: 'Going to sleep?' }), 'ask');
  }
  function markPresent(action = 'chat', { quiet = false } = {}) {
    if (/^\/(afk|sleep|back|away|dnd|donotdisturb|morningreport)(\s|$)/.test(String(action).replace(/^slash /, ''))) return;
    if (AWAY.current.afk) { // this window set the flag: a typed turn here is the owner back (explicit, as before)
      archiveWindow();
      AWAY.current.afk = null;
      setPresence('present', undefined, { human: true }).then((r) => { if (!r.ok) presenceFail(r); }, () => {});
      return;
    }
    // PRESENCE (owner 2026-10-19): a window that never set the flag (restarted TUI) still clears the server's stale one,
    // but only from a real terminal (api.noteActivity is a no-op for --print, pipes and proof runs). Welcome shows once.
    if (!api.noteActivity) return;
    api.noteActivity(action, quiet ? { quiet: true } : undefined).then((r) => {
      if (r?.welcome?.away_text && !AWAY.current.welcomed) { AWAY.current.welcomed = true; say(`✔ Welcome back, you were away ${r.welcome.away_text}`, 'ok'); }
    }, () => {});
  }
  function submit(text) {
    touchSeen();
    AR.current.busyAt = Date.now(); // a just-sent turn is in flight before S.turn shows it: auto-restart must not fire in that gap
    markPresent(/^\//.test(text.trim()) ? `slash ${text.trim().split(/\s+/)[0]}` : 'chat');
    dispatch({ type: 'user', text });
    if (!/^\//.test(text.trim()) && sleepIntent(text)) offerDnd(); // never silently: it asks
    if (progressIntent(text)) { say('/progress-report', 'dim'); progressReport(''); remember(text); R.current.histIdx = -1; return; } // AS-20: read only, answered here
    if (rallyIntent(text)) { remember(text); R.current.histIdx = -1; rallyAsk('').catch((e) => say(`Not done: ${e?.message || 'failed'}.`, 'warn')); return; } // AS-19: /rally's own y/N, never sent to the model
    if (offerSessionsIntent(text)) { remember(text); R.current.histIdx = -1; return; } // AS-6: answered here, never sent to the model
    const tip = intentHint(text); // a hint only: the turn still goes to the model
    const si = sessionsIntent(text); // AS-6 re-drive 2026-11-13: never tip /sessions for a name that is nothing here
    if (tip && !(si && !sessionsIntentKnown(si))) say(tip);
    const panel = intentPanel(text); // the same panel as the command, from local facts, above the answer
    if (panel) showPanel(panel, { local: true });
    remember(text);
    R.current.histIdx = -1;
    runTurn(text);
  }

  async function steer(text) {
    const id = `steer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const s = S.current;
    dispatch({ type: 'steer.add', id, text });
    const r = await api.steer(s.ctx.conversationId, s.turn.id, text, id);
    if (r.ok) return;
    // Put the text back in the draft (in front of anything typed since) instead of losing or replaying it.
    const restore = () => { const cur = B.current.text; edit({ type: 'set', text: cur ? `${text}\n${cur}` : text }); };
    if (r.reason === 'ambiguous') {
      dispatch({ type: 'steer.failed', id, reason: 'Steer may not have been applied; resend? Your text is back in the draft.' });
      restore();
    } else if (r.reason === 'denied') {
      dispatch({ type: 'steer.failed', id, reason: `Steering was denied by policy (${r.message || 'steer_denied_by_policy'}). Your text is back in the draft; it was not run.` });
      restore();
    } else {
      if (r.reason === 'unsupported') { R.current.caps.steer = false; R.current.steerNoted = true; bump(n => n + 1); }
      dispatch({ type: 'steer.converted', id, reason: r.reason === 'turn_finished'
        ? 'That turn already finished; queued your message as the next turn.'
        : STEER_OFF_NOTE });
    }
  }

  async function interrupt() {
    if (R.current.waitingServer) { R.current.abort?.abort(); return; } // QUOXON-FW3: Esc cancels the wait; runTurn restores the text
    const s = S.current;
    if (!s.turn || s.turn.status === 'interrupting') return;
    dispatch({ type: 'interrupt.requested' });
    const r = await api.interrupt(s.ctx.conversationId, s.turn.id);
    const turnId = s.turn.id;
    const local = () => { if (S.current.turn?.id === turnId) { R.current.abort?.abort(); dispatch({ type: 'stopped.local' }); } };
    if (!r.ok) { R.current.caps.interrupt = false; return local(); }
    R.current.fallbackTimer = setTimeout(local, INTERRUPT_FALLBACK_MS);
  }

  // Stop the turn now, locally and for good: tell the server (best effort), abort the stream, and always leave busy cleared.
  function stopTurnNow() {
    const s = S.current, turn = s.turn;
    try {
      if (R.current.waitingServer) { R.current.abort?.abort(); return; }
      if (!turn) return;
      clearTimeout(R.current.fallbackTimer);
      try { Promise.resolve(api.interrupt?.(s.ctx.conversationId, turn.id)).catch(() => {}); } catch { /* best effort */ }
      R.current.abort?.abort();
    } finally {
      if (turn && S.current.turn?.id === turn.id) dispatch({ type: 'stopped.local' });
    }
  }

  // ---- L1 slash commands (models in slash/*.js) ------------------------------------------------
  const help = (model) => dispatch({ type: 'help', model });
  const leaveArmed = (kind) => { // a running turn would be disconnected: ask once, a second ask within 5 s goes ahead
    if (!S.current.turn) return true;
    // C5: a durable turn (the server sends seq) keeps running when we leave; /resume reattaches.
    if (R.current.durable) { say('Quox keeps working; it will be here when you come back. /resume reattaches to the turn.', 'ok'); return true; }
    const t = R.current.leaveAsk;
    if (t && t.kind === kind && Date.now() - t.at < 5000) return true;
    R.current.leaveAsk = { kind, at: Date.now() };
    say(`A turn is running. ${kind === 'restart' ? 'Restarting' : 'Leaving'} disconnects it, and the server stops it before its next step (a tool already running finishes and is recorded). /${kind === 'restart' ? 'restart' : 'quit'} again within 5 s to go ahead, or wait for the turn.`, 'warn');
    return false;
  };
  async function agentsPicker(filter) {
    if (!api.agents) return say('Agents are not available in this mode.', 'warn');
    let list;
    try { list = await api.agents(); } catch (e) { return say(`Couldn't check agents: ${listFailure(e, profile)}`, 'warn'); }
    const rows = filterAgents(list, filter);
    if (!rows.length) return say(filter ? `No agent matches "${filter}". /agents list shows them all.` : 'No agents found.', 'warn');
    PK.current.open({ title: filter ? `Agents matching "${filter}"` : 'Agents', rows: rows.map(agentPickerRow), hint: '↑↓ select · Enter show card · Esc cancel', onPick: (_, i) => command(`/agents ${rows[i].agent_id}`) });
    return undefined;
  }
  async function agentTools(name) {
    if (!api.objects?.agent) return say('Object views are not available in this mode.', 'warn');
    let r;
    try { r = await api.objects.agent(name); } catch (e) { return say(`agent: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}`, 'warn'); }
    if (r?.error) return say(whole(r.error), r.tone || 'warn');
    for (const [t, tone] of toolLines(r.data)) say(whole(t), tone === 'plain' ? undefined : tone);
    return undefined;
  }
  function showWhich(arg) {
    const sl = where.current.slot || null;
    const r = whichReply(arg, {
      profile, agentLogin, org: R.current.orgName ?? org ?? null, agent: SN.current.agent || where.current.agent,
      hat: S.current.ctx.hat, model: modelText(S.current.ctx, MC.current),
      slot: SN.current.slotTarget ? `${SN.current.slotTarget} (chatting)` : sl, slotLive: Boolean(sl && SC.current.listener?.state?.().connected),
      conversationId: S.current.ctx.conversationId, sessionName: SN.current.name
    });
    if (r.error) return say(r.error, 'warn');
    if (r.rows.length === 1) return say(`${r.rows[0][0]}: ${r.rows[0][1]}`);
    return help([{ kind: 'head', text: 'Which' }, ...r.rows.map(([key, text]) => ({ kind: 'row', key, text }))]);
  }
  async function showPanel(cmd, { local = false } = {}) {
    const base = { ctx: S.current.ctx, choice: MC.current, agent: SN.current.agent || where.current.agent, conversationId: S.current.ctx.conversationId };
    if (cmd === '/cost') return help(costModel(LG.current));
    if (cmd === '/status') {
      let hl = R.current.lastHealth || null;
      if (!local && api.health) { hl = await api.health(8000); R.current.lastHealth = hl; if (hl) R.current.lastGoodAt = Date.now(); }
      return help(statusModel({ ...base, profile, org: orgShown(), serverUrl: api.serverUrl?.() || hl?.url || null, health: hl, slot: where.current.slot, sessionName: SN.current.name, version, local: local && !hl }));
    }
    if (cmd === '/context') {
      let skills = R.current.skillsInfo || null; let memory = R.current.memoryInfo || null;
      if (!local) {
        [skills, memory] = await Promise.all([
          api.skills ? api.skills().then(l => ({ ok: true, count: l.length }), e => ({ ok: false, error: e?.status ? `HTTP ${e.status}` : (e?.message || 'failed') })) : { ok: false, error: 'not available in this mode' },
          api.memoryStatus ? api.memoryStatus() : { ok: false, error: 'not available in this mode' }
        ]);
        R.current.skillsInfo = skills; R.current.memoryInfo = memory;
      }
      let server = null; let serverError = null;
      if (!local && base.conversationId && api.conversationContext) {
        try { server = contextFacts(await api.conversationContext(base.conversationId)); }
        catch (e) { serverError = e?.status === 404 ? 'no stored turns yet' : e?.status ? `HTTP ${e.status}` : (e?.message || 'failed'); }
      }
      return help(contextModel({ ...base, server, serverError, tokens: LG.current.conversationTokens(S.current.ctx.conversationId), rules, rulesOn: R.current.rulesOn !== false, skills, memory, screen: { on: SCX.current.on, last: R.current.screenSent || null } }));
    }
    return undefined;
  }
  /** gh #1157: a resume that meets a restarting collector says one calm line and retries with backoff (about 2 min); past the cap it rethrows marked gaveUp. */
  async function reconnecting(fn, st = {}) {
    for (let i = 0; ; i++) {
      try { return await fn(); } catch (e) {
        if (!isResumeRetryable(e) || R.current.closed) throw e;
        if (i >= resumeRetryDelays.length) { if (e && typeof e === 'object') e.reconnectGaveUp = true; throw e; }
        if (!st.noted) { st.noted = true; say(RESUME_RECONNECTING, 'dim'); }
        await new Promise(r => setTimeout(r, resumeRetryDelays[i]));
        if (R.current.closed) throw e;
      }
    }
  }
  function resumeGaveUp(id) { return say(`Quox server is still not answering after about 2 minutes. ${id ? `/resume ${id}` : '/resume'} to try again.`, 'warn'); }
  async function resumeTo(row, st = {}) {
    if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
    let turns;
    try { turns = await reconnecting(() => api.conversationTurns(row.id), st); } catch (e) { if (R.current.closed) return undefined; if (e?.reconnectGaveUp) return resumeGaveUp(row.id); if (e?.status === 404) return say('That conversation is not on the server any more (it keeps them 7 days).', 'warn'); return dispatch({ type: 'error', text: `resume: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}` }); }
    // RESUME: the attachment and the conversation must name the same agent. After a /restart the replayed attach is what the
    // window held when it was saved; if the conversation was with someone else, warn once and start fresh rather than mix.
    const wasAgent = st.fromRestart && /^agent:/.test(restartAttach || '') ? restartAttach.slice(6) : null;
    if (st.fromRestart && wasAgent && row.agent && row.agent !== wasAgent) return say(`That conversation was with ${row.agent}, but this window was attached to ${wasAgent}. Starting a fresh conversation with ${wasAgent}; /resume brings the ${row.agent} one back.`, 'warn');
    const t = turnsToHistory(turns);
    const shownTitle = cleanTitle(row.title) && row.title !== '(untitled)' ? cleanTitle(row.title) : (titleFromTurns(turns) || '(untitled)'); // never rendered UI
    dispatch({ type: 'ctx', ctx: { conversationId: row.id } });
    SN.current.name = loadNames(namesPath)[row.id]?.name || null; SN.current.saved = null;
    if (!t.total && SN.current.name) SN.current.saved = `${row.id}|${SN.current.name}`; // nothing found: do not re-stamp the saved name
    say(`Resumed "${whole(shownTitle)}"${row.agent ? ` with ${row.agent}` : ''}.`, 'ok');
    dispatch({ type: 'history.add', items: RH.current?.conversationId === row.id ? [] : t.items, answers: t.answers }); // after a restart the replayed snapshot already shows these turns
    if (!st.fromRestart && row.agent && row.agent !== SN.current.agent) { R.current.noGreeting = true; await command(`/attach agent:${row.agent}`); } // next turns go to the agent this conversation was with
    if (!t.total && agentLogin && row.byName) {
      const h = humanProfiles.find(x => x !== profile);
      return say(`${row.byName} was saved by another profile. Start with quox -p ${h || '<human profile>'} to resume it.`, 'warn');
    }
    say(t.total ? `Showing the last ${t.shown} of ${t.total} stored messages. Your next message continues this conversation.` : 'The server has no stored messages for it (it keeps them 7 days). Your next message continues it anyway.', 'dim');
    return reattachIfRunning(row.id);
  }
  async function resumeCmd(q, { fromRestart = false } = {}) {
    if (!api.conversations || !api.conversationTurns) return say('Resume is not available in this mode.', 'warn');
    let rows; const st = { fromRestart };
    try {
      const [list, index] = await reconnecting(() => Promise.all([api.conversations(30), api.sessionsIndex ? api.sessionsIndex().catch(() => null) : null]), st);
      rows = resumeRows(list, index, loadNames(namesPath));
    } catch (e) { if (R.current.closed) return undefined; if (e?.reconnectGaveUp) return resumeGaveUp(q ? String(q).trim() : null); return dispatch({ type: 'error', text: `resume: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}` }); }
    if (q) {
      const m = matchConversation(rows, q);
      if (m.row) return resumeTo(m.row, st);
      if (!m.ambiguous) {
        // Beyond the last 30 listed: a full id, or an exact saved local name, resumes directly.
        const names = loadNames(namesPath); const want = String(q).trim();
        if (/^QXC_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(want)) return resumeTo({ id: want, title: names[want]?.name || want, agent: null }, st);
        const hit = pickNamed(names, want, profile);
        if (hit?.ambiguous) return say(`"${q}" matches ${hit.ambiguous.length} conversations (saved by different profiles): ${hit.ambiguous.map(x => x.slice(0, 12)).join(', ')}. Use more of the id.`, 'warn');
        if (hit) return resumeTo({ id: hit.id, title: hit.entry.name, agent: null, byName: want }, st);
      }
      return say(m.ambiguous ? `"${q}" matches ${m.ambiguous.length} conversations: ${m.ambiguous.map(x => x.slice(0, 12)).join(', ')}. Use more of the id.` : `No recent conversation matches "${q}". /resume lists them.`, 'warn');
    }
    if (!rows.length) return say('No recent conversations to resume.');
    const now = Date.now();
    PK.current.open({ title: 'Resume a conversation', rows: rows.map(r => pickerRow(r, now)), hint: '↑↓ select · Enter resume · Esc cancel', onPick: (_, i) => resumeTo(rows[i]) });
    return undefined;
  }
  // ---- /dragon explain | ask | sleep (dragonModes.js) -----------------------------------------------
  const dragonTalkVisible = (now = Date.now()) => {
    const d = R.current.dragonTalk;
    return Boolean(d) && (d.armed || !d.endedAt || now - d.endedAt < 4000);
  };
  /** One governed turn on whichever provider is selected, framed for the simplest possible answer. */
  function dragonTurn(label, prompt) {
    const d = R.current.dragonTalk = { since: Date.now(), endedAt: null, armed: false, label };
    say(label, 'ok');
    Promise.resolve(runTurn(prompt)).catch(() => {}).finally(() => { d.endedAt = Date.now(); bump(n => n + 1); });
    bump(n => n + 1);
    return true;
  }
  function dragonExplain() {
    if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
    const o = lastOutput(S.current);
    if (!o) return say(NOTHING_TO_EXPLAIN);
    return dragonTurn(DRAGON_EXPLAINS, explainPrompt(o.text));
  }
  function dragonAsk(question) {
    if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
    if (!question) { R.current.askArmed = true; R.current.dragonTalk = { since: Date.now(), endedAt: Date.now(), armed: true, label: ASK_PROMPT }; bump(n => n + 1); return true; }
    dispatch({ type: 'user', text: question });
    return dragonTurn(DRAGON_ANSWERS, askPrompt(question));
  }
  function dragonSleep() {
    if (!isInteractive) return say('/dragon sleep needs an interactive terminal.', 'warn');
    if (S.current.approvals.length) return say('An approval is waiting. Answer it first; the dragon will not sleep over it.', 'warn');
    R.current.sleep = { startedAt: Date.now(), wakeAt: null, still: !motionOn || mono() };
    bump(n => n + 1); return true;
  }
  function dragonFly() { // one pass of the dragon in flight in the live region; Esc stops it, a new call restarts it
    const room = flyRoom(termRows(stdout), chromeH.current ?? 10); if (!room.ok) return say(room.note, 'warn'); // too small: say so, never silently nothing
    R.current.fly = { startedAt: Date.now(), still: !motionOn || mono() };
    bump(n => n + 1); return true;
  }
  const flyActive = (now = Date.now()) => { const f = R.current.fly; return Boolean(f) && now - f.startedAt < (f.still ? FLY_STILL_MS : FLY_PASS_MS + 400); };
  // ---- /screensaver (screensaver.js): the dragon pantheon on the alternate screen; presence is never touched -----------
  /** What a screensaver must never hide: approval cards, open asks, the open run request. */
  const saverAlertsNow = () => saverAlerts({ approvals: S.current.approvals, waiting: waitingTally().approvals, asks: S.current.asks, run: runAskOpen() ? (SC.current.runAsk?.askId || 'run') : null });
  function saverStart() {
    const gate = saverGate({ tty: isInteractive && Boolean(stdout?.isTTY), hold: typeof stdout?.hold === 'function' && typeof stdout?.direct === 'function', off: motionPolicy(env).off, cols: stdout?.columns, rows: termRows(stdout) });
    if (!gate.ok) return say(gate.line, 'warn');
    if (R.current.saver) return true;
    if (R.current.sleep || MO.current.view) return say('The screensaver waits until the screen is back to the conversation.', 'warn');
    if (S.current.approvals.length) return say('An approval is waiting. Answer it first; the screensaver will not cover it.', 'warn');
    const full = delegationDragonsFull();
    if (!full) return say('The screensaver could not read the dragon art.', 'warn');
    finishIntro(); // nothing may reach Static while the writes are held
    if (!stdout.hold()) return say(gate.line, 'warn');
    R.current.saver = { startedAt: Date.now(), order: pantheonOrder(Object.keys(full)), full, base: saverAlertsNow(), still: !motionOn || motionPolicy(env).still, colour: artColour(env), painted: null, animating: false, endsAt: 0 };
    R.current.saverExitFn = () => saverRestore(SAVER_RESTORE); // a crash never strands the terminal on the alternate screen or with the cursor hidden
    process.once('exit', R.current.saverExitFn);
    stdout.direct(`${ALT_ON}\x1b[?25l`);
    saverTick();
    bump(n => n + 1); return true;
  }
  /** Back to the main screen (the terminal restores it exactly), then Ink's held writes go out in order. */
  function saverLeave() {
    if (!R.current.saver) return false;
    R.current.saver = null;
    if (R.current.saverExitFn) { process.off('exit', R.current.saverExitFn); R.current.saverExitFn = null; }
    try { stdout.direct(ALT_OFF); } catch { /* closed */ }
    try { stdout.release(); } catch { /* closed */ }
    return true;
  }
  function saverEnd(reason) {
    if (!saverLeave()) return;
    const why = { small: 'Screensaver closed: the terminal is smaller than 40x12.', approval: 'Screensaver closed: an approval arrived.', ask: 'Screensaver closed: a question is waiting for you.', run: 'Screensaver closed: a run request is waiting for you.' }[reason];
    if (why) say(why, reason === 'small' ? 'dim' : 'warn'); else bump(n => n + 1);
  }
  /** One step of the shared clock (or a render): end it if it must, else paint the frame when it changed. */
  function saverTick(now = Date.now()) {
    const sv = R.current.saver;
    if (!sv || R.current.exiting) return;
    const cols = stdout.columns, rows = termRows(stdout);
    const why = saverExit({ cols, rows, base: sv.base, cur: saverAlertsNow() });
    if (why) { saverEnd(why); return; }
    const slot = saverSlot(now - sv.startedAt, sv.order.length);
    const id = sv.order[slot.index], rec = sv.full[id];
    const f = pantheonFrame(id, rec, slot.t, { cols, rows, colour: sv.colour, animate: !sv.still });
    if (!f) { saverEnd('small'); return; }
    sv.animating = f.animating; sv.endsAt = slot.endsAt;
    const view = `${cols}x${rows}|${slot.index}|`, key = view + f.key;
    if (key === sv.painted) return;
    stdout.direct(saverPaint({ frame: f.frame, fit: f.fit, colour: sv.colour, caption: saverCaption(rec.name, slot.index, sv.order.length, cols), cols, clear: !sv.painted?.startsWith(view) }));
    sv.painted = key;
  }
  function wakeDragon() {
    const sl = R.current.sleep;
    if (!sl || sl.wakeAt != null) return;
    sl.wakeAt = Date.now();
    const end = () => { R.current.sleep = null; bump(n => n + 1); };
    if (sl.still) end(); else R.current.wakeTimer = setTimeout(end, WAKE_MS + 60);
    bump(n => n + 1);
  }

  function openConfig() {
    const list = [...settingsList(), OBSERVE_SETTING]; // quox#2222: where /observe notes go, shown (read-only) in the card
    const saved = api.settings ? api.settings() : (R.current.sessionSettings ||= {});
    const vals = { verbose: S.current.verbose, ...saved, sound: SND.current.settings?.().profile };
    // R3 D2: changes are staged in the card; Enter saves them, Esc (or typing) discards them.
    let staged = {};
    const apply = (it, v) => {
      vals[it.id] = v;
      if (it.id === 'sound') { SND.current.command(v, say); return; } // the sound controller saves its own profile
      const ok = api.saveSetting ? api.saveSetting(it.id, v) : ((R.current.sessionSettings ||= {})[it.id] = v, false);
      if (it.id === 'verbose') dispatch({ type: 'verbose', mode: v });
      // Theme and motion apply to what is drawn from now on; history already in scrollback keeps its look
      // (repainting it would print the whole transcript again).
      if (it.id === 'theme' || it.id === 'motion') applySettings(vals, env);
      R.current.configSaved = ok;
    };
    const commit = () => {
      const ids = Object.keys(staged);
      if (!ids.length) return;
      for (const id of ids) apply(list.find(x => x.id === id), staged[id]);
      const what = ids.map(id => `${id} ${staged[id]}`).join(', ');
      staged = {};
      say(`${api.saveSetting ? `Saved to profile ${profile}` : 'Applied for this session'}: ${what}.${ids.includes('theme') ? ' The theme applies to new output; earlier lines keep their colours.' : ''}`, 'ok');
    };
    PK.current.open({
      title: api.saveSetting ? `Settings · Enter saves to profile ${profile} · Esc cancels` : 'Settings · Enter applies for this session · Esc cancels',
      rowsFn: () => configRows(list, { ...vals, ...staged }, { model: modelLabel(S.current.ctx, MC.current) || 'auto' }).map((r, i) => (list[i].id in staged ? { ...r, note: 'unsaved · Enter saves' } : r)),
      hint: '↑↓ select · ←→ or Space change · Enter save · Esc cancel · typing goes to the composer',
      onAdjust: (i, dir) => {
        const it = list[i]; if (it.action) return;
        const now = it.id === 'motion' ? (normaliseLevel(vals.motion) || it.def) : (vals[it.id] ?? it.def); // F3: a pre-levels full/reduced profile
        const v = cycle(it, staged[it.id] ?? now, dir);
        if (v === now) delete staged[it.id]; else staged[it.id] = v;
      },
      onClose: () => { if (Object.keys(staged).length) say('Settings closed; nothing saved.', 'dim'); staged = {}; },
      onPick: (_, i) => { commit(); if (list[i].action === 'model') command('/model'); else if (list[i].action === 'observe') say(`/observe notes go to the ${observeSlot()} slot. Change it: /observe to <slot>`, 'dim'); }
    });
  }

  // ---- QUOXON-FW8: ! commands ---------------------------------------------------------------------
  function bangCommand(bang, { echoed = false } = {}) {
    if (isWebPty(env)) return say(SHELL_REFUSED, 'warn'); // QUOXON web PTY: the browser terminal has no shell
    if (bang.kind === 'reserved') return say('!! is reserved. Use ! followed by a command, e.g. !ls or !quox inbox list.', 'warn');
    if (bang.kind === 'empty') return say('Usage: !<command> runs it here, !quox <args> runs this quox as you. Output stays on your screen; /share sends it to Quox.', 'warn');
    let plan = { cmd: bang.cmd };
    if (bang.kind === 'quox') {
      plan = quoxArgv(bang.args, { profile });
      if (plan.refuse && !plan.tty) return say(plan.refuse, 'warn');
    }
    const cmd = bang.cmd;
    const timeoutMs = Number(env.QUOX_BANG_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
    if (!echoed) say(`$ ${cmd}`, 'accent');
    // BANG-TTY (owner 2026-10-16): a known interactive command or an interactive quox leaf gets the terminal
    if (plan.tty || needsTerminal(bang)) return bangHandOver(cmd, plan.tty || plan);
    let pending = ''; let timer = null;
    const flush = (all) => {
      if (R.current.exiting) { pending = ''; return; }
      let out = pending;
      if (!all) { const i = out.lastIndexOf('\n'); if (i < 0) return; out = out.slice(0, i + 1); }
      pending = pending.slice(out.length);
      out = cleanOutput(out).replace(/\n+$/, '');
      if (out) dispatch({ type: 'bang.out', text: out });
    };
    const run = runBang(plan, { cwd: process.cwd(), env, timeoutMs, columns: cols - 2, onData: (t) => { pending += t; if (!timer) timer = setTimeout(() => { timer = null; flush(false); }, 80); } });
    const slow = setTimeout(() => { if (R.current.bang?.run === run && !R.current.exiting) say('still running (Ctrl+C stops it)', 'accent'); }, 5000);
    R.current.bang = { run, cmd };
    run.done.then((r) => {
      clearTimeout(timer); clearTimeout(slow); timer = null; flush(true);
      R.current.bang = null;
      const results = R.current.bangResults ??= [];
      results.push({ cmd, text: r.text, truncated: r.truncated });
      if (results.length > 10) results.shift();
      transcript?.bang?.(cmd, r.timedOut ? 'timeout' : r.killed ? 'killed' : r.code);
      if (R.current.exiting) return;
      if (r.truncated) say(bangTruncNote(r), 'warn');
      if (ttyFailure(r)) { say(bangFooter(r, { timeoutMs }), 'warn'); return bangHandOver(cmd, plan); } // it wanted a terminal: retry handed over
      if (r.stdinNote) say(r.stdinNote, 'warn');
      say(bangFooter(r, { timeoutMs }), r.code === 0 && !r.timedOut && !r.killed ? 'ok' : 'warn');
      bump(n => n + 1);
    });
  }

  /** BANG-TTY: run a ! command with the terminal handed over (the run-request path: raw mode and mouse off, back after). */
  function bangHandOver(cmd, plan) {
    say('This needs a real terminal: handing it over. Quit it to come back.', 'dim');
    const hold = { run: { kill: () => {}, done: null }, cmd, handover: true };
    R.current.bang = hold; // nothing else starts in the gap before the hand-over
    setTimeout(() => {
      if (R.current.bang === hold) R.current.bang = null;
      if (R.current.closed || R.current.exiting) return;
      const target = plan.argv ? { file: process.execPath, args: plan.argv } : { cmd: plan.cmd ?? cmd };
      const r = handOverRun({ ...target, env, cwd: process.cwd(), stdout, setRawMode: isRawModeSupported ? setRawMode : null, spawn: runSpawn, resume: mouseResume() });
      transcript?.bang?.(cmd, r.error ? 'error' : (r.signal || r.code));
      say(runFooter(r), !r.error && !r.signal && r.code === 0 ? 'ok' : 'warn');
      bump(n => n + 1);
    }, runHandOverDelayMs);
    return undefined;
  }

  function cliSlashRun(hit) {
    if (hit.error) return say(`${hit.error}`, 'warn');
    if (hit.cls === 'never') return say(`${hit.display} will not run from here (credentials, install or other never-from-chat commands). Run it in your own terminal if you mean it.`, 'warn');
    const bang = { kind: 'quox', args: hit.args, cmd: hit.display };
    if (hit.cls === 'write') { R.current.cliAsk = { bang, at: Date.now() }; say(hit.display, 'accent'); return ask('Run it?', { action: hit.display, reason: 'This quox command writes.' }); }
    if (R.current.bang) return say('A command is still running. Ctrl+C stops it.', 'warn');
    say(`ran ${hit.display}`, 'dim');
    return bangCommand(bang);
  }

  function shareCommand(arg) {
    const res = R.current.bangResults || [];
    if (!res.length) return say('Nothing to share yet. Run a command with ! first, e.g. !quox inbox list, then /share.', 'warn');
    const n = arg ? Number(arg) : 1;
    if (!Number.isInteger(n) || n < 1 || n > res.length) return say(`Usage: /share [N] where N is 1 (latest) to ${res.length}.`, 'warn');
    const r = res[res.length - n];
    const sh = shareText(r.text);
    R.current.shared = [...(R.current.shared || []).filter(x => x.cmd !== r.cmd), { cmd: r.cmd, text: sh.text, truncated: sh.truncated }];
    say(`Output of \`${r.cmd}\` will be shared with Quox with your next message${sh.truncated ? ' (first 16 KB only, it was longer)' : ''}.`, 'accent');
  }

  /** /update (owner 2026-10-16): the shared updater (core/selfUpdate.js) checks, the y answer hands the terminal to it. */
  async function updateCommand() {
    if (!onRestart) return say('Update is not available in this mode.', 'warn');
    if (!runsLeaveArmed('update')) return undefined;
    if (S.current.turn) return say('A turn is running. Wait for it, then /update.', 'warn');
    if (R.current.updateChecking) return say('Already checking for updates…', 'dim');
    R.current.updateChecking = true;
    say('Checking for updates…', 'dim');
    let plan;
    try {
      const u = selfUpdate;
      plan = updater ? await updater.check() : await u.checkUpdate(u.detectInstall({}));
      const lines = u.updateLines(plan);
      const tone = !plan.ok || plan.refused ? 'warn' : plan.upToDate ? 'ok' : undefined;
      for (const l of lines) say(l.startsWith('  · ') ? whole(l) : l, tone); // a refusal or failure is said in full
      if (!plan.ok || plan.upToDate || plan.refused) return undefined;
      R.current.updateAsk = { plan, at: Date.now() };
      return say(u.updateAsk(plan), 'ask');
    } catch (e) {
      return say(`Could not check for updates: ${e?.message || e}`, 'warn');
    } finally { R.current.updateChecking = false; }
  }

  // PROFILE-SWITCH: an agent-login window that needs a person offers the human login (y switches, never automatic);
  // with no human login on this machine it offers `quox login -p <name>` as a run card instead.
  function offerSwitch() {
    const { profile: me, agentLogin: isAgent } = WHO.current;
    if (!isAgent) return undefined;
    const human = humanProfiles.find(x => x !== me && okProfileName(x));
    if (human) { R.current.profileAsk = { name: human, at: Date.now() }; return say(switchAskLine(me, human), 'ask'); }
    const cand = loginCandidates.find(x => x !== me && okProfileName(x)) || 'me';
    return offerLogin(cand, `This window is an agent login (${me}) and no human login is signed in on this machine.`);
  }
  // STARTUP OFFER (owner 2026-10-28): `quox` opened on an agent login while human logins exist asks once, y/N, to
  // restart as the first human profile (the rest are in /profile). N keeps the agent window; the intro warning stays.
  function offerStartupSwitch() {
    const { profile: me, agentLogin: isAgent } = WHO.current;
    if (!isAgent) return undefined;
    const human = humanProfiles.find(x => x !== me && okProfileName(x));
    if (!human) return undefined;
    R.current.profileAsk = { name: human, at: Date.now() };
    return say(startupSwitchAskLine(me, human, humanProfiles.filter(x => x !== me && x !== human).length), 'ask');
  }
  // Plain-language slot attach: a known slot gets the /slot offer (y runs it); anything else is ordinary chat.
  async function offerSlotAttach(nm, text) {
    let rows = null;
    try { rows = await api.slots(); } catch { rows = null; }
    const known = Array.isArray(rows) && rows.find(x => String(x.name).toLowerCase() === nm.toLowerCase());
    if (!known) { submit(text); return; }
    const line = `/slot ${known.name}`;
    dispatch({ type: 'user', text });
    R.current.suggestAsk = { line, at: Date.now() };
    ask(`Run ${line}?`, { action: line, reason: `"${whole(text)}" is a request to attach to that slot` });
  }
  function offerLogin(name, lead) {
    return armRun(loginRunRequest(name, `${lead} Sign ${name} in, then /profile ${name} switches this window to it.`, runNow()), { who: 'Quox', glyph: 'Ⓠ', text: '' });
  }
  /** Switch this window to `name`: in place when main can build its api (keeps everything), else /restart into -p name. */
  async function switchTo(name, then = null) {
    const me = WHO.current.profile;
    if (!okProfileName(name)) return say(`"${whole(String(name))}" is not a profile name.`, 'warn');
    if (name === me) return say(`This window is already ${me}.`, 'dim');
    if (S.current.turn) return say('A turn is running. Wait for it (or press Esc), then switch.', 'warn');
    if (!runsLeaveArmed('profile')) return undefined;
    if (switchProfile && !where.current.slot) { // a held slot belongs to the old identity: the restart hand-over carries it properly
      say(`Switching this window to ${name}…`, 'dim');
      let r;
      try { r = await switchProfile(name, { org: api.windowOrgId?.() || null }); } catch (e) { r = { ok: false, reason: e?.message || 'failed' }; }
      if (r?.ok && r.api) {
        APX.current.live = r.api;
        const next = { profile: name, agentLogin: Boolean(r.agentLogin) };
        WHO.current = next; setWho(next);
        if (r.orgName !== undefined) R.current.orgName = r.orgName;
        R.current.notify = { fails: 0, authLost: false };
        dispatch({ type: 'notify', patch: { error: null } });
        refreshNotify(); refreshRoster();
        say(`✔ Switched this window to ${name}. Same conversation${SN.current.agent ? `, still attached to ${SN.current.agent}` : ''}.${r.note ? ` ${r.note}` : ''}`, 'ok');
        if (then) sessionsVerb(then, { fromCarry: true }); // AS-6: now as the person; its own checks and yes or no
        return undefined;
      }
      if (r?.reason === 'not_signed_in') return offerLogin(name, `${name} is not signed in on this machine.`);
      if (!onRestart) return say(`Could not switch to ${name} (${r?.reason || 'failed'}). Still ${me}.`, 'warn');
      say(`Could not switch in place (${r?.reason || 'failed'}). Restarting into ${name} instead.`, 'warn');
    } else if (!switchProfile && !humanProfiles.includes(name)) return offerLogin(name, `${name} is not a signed-in profile on this machine.`);
    if (!onRestart) return say(`Switching profile is not available in this mode. Quit and run: quox -p ${name}`, 'warn');
    const carry = then ? sessionsCarry(then.verb, then.name) : null; // AS-6: the pending act rides the restart, validated
    return doRestart({ profile: name, ...(carry ? { sessions: carry } : {}) });
  }

  /** RUN-KEYSTROKE (VULCAN FND_01M7DX81SH5596F20SQYNZ8K6Q): restart, exit, profile switch and update all stop running
   *  background commands. Auto: held, with one line. A person: warned once; the same action again within 30 s goes ahead,
   *  and each cut run gets its own line, a transcript record and a result back to its sender. */
  function runsLeaveArmed(kind, { auto = false } = {}) {
    const running = [...(SC.current.bg?.values() || [])].filter((e) => e.state === 'running');
    if (!running.length) return true;
    const n = running.length; const ids = running.map((e) => e.id).join(', '); const one = n === 1;
    if (auto) { const a = AR.current; if (a.bgHeldId !== a.newId) { a.bgHeldId = a.newId; cdLog('held'); say(`↻ Restart held: ${n} background run${one ? ' is' : 's are'} still running (${ids}). It restarts once ${one ? 'it finishes' : 'they finish'}; /runs shows ${one ? 'it' : 'them'}.`, 'dim'); } bump((x) => x + 1); return false; }
    const w = R.current.leaveRunsWarn;
    if (!w || w.kind !== kind || Date.now() - w.at > 30000) { R.current.leaveRunsWarn = { kind, at: Date.now() }; say(`${n} background run${one ? ' is' : 's are'} still running (${ids}). ${kind === 'exit' ? 'Quitting' : kind === 'profile' ? 'Switching profile' : kind === 'update' ? 'Updating' : 'Restarting'} would stop ${one ? 'it' : 'them'}. Wait (/runs), or do it again within 30 s to go ahead anyway.`, 'warn'); bump((x) => x + 1); return false; }
    R.current.leaveRunsWarn = null;
    for (const e of running) {
      say(`✂ ${e.id} (${e.who}) cut by ${kind}: ${whole(String(e.cmd || ''))}`, 'warn');
      transcript?.action({ type: 'run.cut', id: e.id, kind });
      try { reportRun(e.ra, { error: `not finished: cut by ${kind} of the owner's terminal`, ms: Date.now() - e.startedAt }); } catch { /* the sender is told when it can be */ }
      e.state = 'cut';
    }
    return true;
  }
  // RUN-KEYSTROKE (VULCAN re-review 2): a closed terminal (SIGHUP) or a kill (SIGTERM) still ends the client and its
  // background runs (a residual, see STATUS_AND_LIMITS), but each live run is first recorded as cut, then the signal
  // takes its normal course.
  React.useEffect(() => {
    if (!signalTarget?.once) return undefined;
    const on = (sig) => () => {
      for (const e of SC.current.bg?.values() || []) if (e.state === 'running') { transcript?.action({ type: 'run.cut', id: e.id, kind: `signal ${sig}` }); e.state = 'cut'; }
      if (R.current.saver) saverRestore(SAVER_RESTORE); // DRAGONS /screensaver (VULCAN): the re-raised signal skips 'exit', so leave the alternate screen and show the cursor here
      reRaise(sig);
    };
    const h = { SIGHUP: on('SIGHUP'), SIGTERM: on('SIGTERM') };
    for (const [sig, fn] of Object.entries(h)) signalTarget.once(sig, fn);
    return () => { for (const [sig, fn] of Object.entries(h)) signalTarget.removeListener?.(sig, fn); };
  }, []);
  async function doRestart(extra = {}, { auto = false } = {}) {
    if (R.current.restarting) return say('Already restarting…', 'dim');
    if (!runsLeaveArmed('restart', { auto })) return undefined; // RUN-KEYSTROKE: a restart never cuts a running command silently
    R.current.restarting = true; stopCountdown();
    let target;
    if (restartCheck) { // never let go of the terminal for a quox that cannot start: say so and stay
      say('Checking the installed quox…', 'dim');
      const c = await restartCheck();
      if (!c.ok) { R.current.restarting = false; return say(`Could not restart: ${c.bin} did not start (${c.error}). Still in this client.`, 'warn'); }
      target = c.onPath || undefined;
    }
    if (auto && heldForMessage()) { R.current.restarting = false; cdLog('held'); sayHeldForMessage(); bump(n => n + 1); return undefined; } // sent while the check ran: never cut it
    if (R.current.unsent) { // the restart cuts a send the server has not taken: keep it for the next window
      saveUnsent(unsentPath, { profile, conversationId: S.current.ctx.conversationId || null, text: R.current.unsent.text });
      say('Your message was not sent yet; it will be back in the composer after the restart.', 'warn');
    }
    say(`Restarting${S.current.ctx.conversationId ? ' into this conversation' : ''}…`, 'dim');
    AR.current.lastRestartAt = Date.now(); api.saveSetting?.('lastRestartAt', AR.current.lastRestartAt); // the next window reads it: restarts coalesce
    // owner 2026-11-17 ("restart loses slot chat"): keep what this window shows for the next one (restartHistory.js); a profile switch does not carry it
    const snap = restartHistoryPath && (!extra.profile || extra.profile === profile) && saveRestartHistory(restartHistoryPath, { profile, conversationId: S.current.ctx.conversationId || null, history: S.current.history.map((it) => { const c = LOGR.current?.ids.get(it.id); return c && !it.logCid ? { ...it, logCid: c } : it; }) }) ? restartHistoryPath : null;
    onRestart({ conversationId: S.current.ctx.conversationId || null, name: SN.current.name || null, slot: where.current.slot || null, attach: SN.current.agent ? `agent:${SN.current.agent}` : (SN.current.slotTarget ? `slot:${SN.current.slotTarget}` : null), org: api.windowOrgId?.() || null, ...(MD.current === 'plan' ? { mode: 'plan' } : {}), ...(R.current.declinedSlot || restartDeclined ? { declined: R.current.declinedSlot || restartDeclined } : {}), bin: target, ...(snap ? { history: snap } : {}), ...extra });
    return exit(30);
  }

  // INSTANT-FEEDBACK (owner 2026-10-26): every slash command goes through here, so any async handler shows `⠋ <verb>…`
  // within 100 ms until its result or error line. A command run from inside another one reuses the outer spinner.
  async function command(line) {
    if (R.current.spinOn || !/^\s*\/(?!\/)/.test(String(line))) return commandRun(line);
    R.current.spinOn = true;
    try {
      return await runWithSpinner(() => commandRun(line), {
        verb: spinnerVerb(line),
        show: (t) => dispatch({ type: 'notify', patch: { spinner: t } }),
        hide: () => dispatch({ type: 'notify', patch: { spinner: '' } }),
        register: (stop) => { R.current.spinStop = stop; }
      });
    } finally { R.current.spinOn = false; R.current.spinStop = null; }
  }
  // A command the TUI dispatches from inside another one (/sleep -> /dragon sleep) is not the owner typing: it never marks present.
  async function commandRun(line) {
    const nested = (R.current.cmdDepth || 0) > 0; R.current.cmdDepth = (R.current.cmdDepth || 0) + 1;
    try { return await commandBody(line, nested); } finally { R.current.cmdDepth -= 1; }
  }
  async function commandBody(line, nested) {
    if (/^\/\/(\s|$)/.test(line.trim())) line = line.trim().replace(/^\/\//, '/devnote');
    const [cmd0, arg] = line.trim().split(/\s+/);
    const rest0 = line.trim().replace(/^\S+\s*/, '');
    const cmd = (cmd0 === '/agent' || cmd0 === '/attach') ? (attachRoutesToAgents(rest0) ? '/agents' : '/attach') : cmd0; // owner 2026-11-13: /agent is /attach; its list and tools forms still go to /agents
    if (!nested && !['/afk', '/sleep', '/back', '/away', '/dnd', '/donotdisturb', '/morningreport', '/screensaver'].includes(cmd)) markPresent(`slash ${cmd}`); // PRESENCE: any slash command but /afk and /sleep is the owner being back
    if (cmd !== '/devnote' && cmd !== '/context') SCX.current.command(line.trim());
    if (cmd !== '/devnote') transcript?.command((/^\/(authenticate|authorise|authorize)$/.test(cmd) && !/^[\d,\s-]*$/.test(line.trim().replace(/^\S+\s*/, ''))) || (cmd === '/verify-email' && /(^|\D)\d{6}(\D|$)/.test(line)) ? cmd : line); // QUOXON-STEPUP: never record a stray argument that might be a PIN
    const restArg = line.trim().replace(/^\S+\s*/, '');
    touchSeen();
    if (!nested) { const ue = findCommandEntry(cmd); if (ue && ue.status === 'active') { R.current.slashUse = bumpUse(R.current.slashUse ?? (api.settings?.() || {})[USE_SETTING], ue.id); api.saveUseCounts?.(R.current.slashUse); } } // palette: most-used first among prefix matches (own method: not a settings change)
    if (TIPS.some(x => tryCommand(x) === cmd) && !TP.current.used.includes(cmd)) { TP.current.used = [...TP.current.used, cmd]; api.saveSetting?.('tipsUsed', TP.current.used); } // using a thing retires its tip
    let objArg = restArg;
    if (cmd === '/agents') { // list picker, tools list, or the card (agents.js: list/tools/show are verbs, never names)
      const p = parseAgentsArgs(restArg);
      if (p.mode === 'usage') return say(p.text, 'warn');
      if (p.mode === 'list') return agentsPicker(p.filter);
      if (p.mode === 'tools') return agentTools(p.name);
      objArg = p.name;
    }
    if (OBJECT_CMDS.has(cmd) && !(cmd === '/rules' && arg)) { // inline object views (objects/): a card into history, or an honest note
      const r = await runObjectCommand(cmd, objArg, { objects: api.objects, rules, rulesOn: R.current.rulesOn, items: [...S.current.history, ...S.current.blocks], conversationId: S.current.ctx?.conversationId, cols });
      if (r) return r.object ? dispatch({ type: 'object', obj: r.object }) : r.lines ? r.lines.forEach(l => say(l, r.tone)) : say(r.note, r.tone); // wrap, never clip: notes carry ids and hints
    }
    switch (cmd) {
      case '/copy': {
        const r = pickCopy(S.current.answers, arg || '');
        if (r.error) return say(r.error, 'warn');
        if (stdout?.isTTY) stdout.write(osc52(r.text));
        return say(`copied ${r.text.length.toLocaleString('en-US')} chars to the clipboard (needs a terminal that allows OSC 52)`, 'dim');
      }
      case '/share': return shareCommand(arg);
      case '/devnote': {
        if (!devObserverOn()) return say(DEV_OBSERVER_REFUSAL, 'warn');
        if (!restArg) return say('Usage: /devnote <text>  (or // text). Nothing to note.', 'warn');
        if (!transcript?.note) return say('notes need dev transcripts on (touch ~/.config/quox/dev-transcripts)', 'warn');
        transcript.note(restArg.slice(0, 2000));
        return say('noted for the observer', 'dim');
      }
      case '/note': { // TUI-NOTE: a NotesQ note, same backend as `quox notes new`
        if (!restArg) return say('Usage: /note <text>  (saves a NotesQ note; /notes lists them).', 'warn');
        if (!api.createNote) return say('NotesQ is not available in this window. Run quox notes new from a signed-in terminal, or enable NotesQ for your org in the dashboard.', 'warn');
        const r = await api.createNote(restArg);
        if (!r.ok) return say(r.message, 'warn');
        return say(`Saved note "${r.title}" (${r.id}). /notes lists your notes (or quox notes ls).`, 'ok');
      }
      case '/notes': return cliSlashRun(resolveCliSlash('/notes', 'ls'));
      case '/contact': return cliSlashRun(resolveCliSlash('/contact', restArg)); // registered command; runs as the quox contacts leaf
      case '/rename': {
        if (!restArg) return say(SN.current.name ? `Session name: ${SN.current.name}` : 'This session has no name. Use /rename <name>.');
        const n = cleanName(restArg);
        SN.current.name = n; SN.current.saved = null; bump(x => x + 1);
        if (where.current.slot && api.checkoutSlot) { // the slot's holder label follows the name, or this window would be locked out of its own slot
          const r = await api.checkoutSlot(where.current.slot, n, { take: true });
          if (!r.ok) return say(`Session named "${n}", but slot ${where.current.slot} still carries the old label: ${r.message}`, 'warn');
        }
        return say(`Session named "${n}".`, 'ok');
      }
      case '/challenge': return CH.current.run(restArg);
      case '/spawn': return SPN.current.run(restArg);
      case '/ask': // owner typed /ask hyperion <question> (2026-10-16): same as /say
      case '/say': { // QUOXON-MESH: straight to a slot, no model turn
        const m = /^(\S+)\s+([\s\S]*\S[\s\S]*)$/.exec(restArg || '');
        if (!m) return say('Usage: /say <slot>[,<slot>...] <text>', 'warn');
        const to = [...new Set(m[1].split(',').map(x => x.trim().toLowerCase()).filter(Boolean))];
        if (to.length < 2) { // SAY-LAST-TARGET: a first word that is not a slot is part of the message when a recent target exists
          const first = to[0] || m[1].toLowerCase();
          const last = R.current.lastSay;
          const list = await slotRowsBounded();
          const rows = list.rows || [];
          const offerLast = () => { // only ever for a word that names nothing anywhere, every lookup answered (sessionResolve.js)
            if (last && Date.now() - last.at < 2 * 3600000) {
              R.current.sayLastAsk = { slot: last.slot, text: restArg.trim(), at: Date.now() };
              return say(askText(`Send to ${last.slot}?`, { keys: 'y send · n cancel', action: `send the whole message to ${last.slot}` }), 'ask');
            }
            return say(sayWhoText(rows), 'warn');
          };
          if (looksLikeAddress(m[1])) return offerLast(); // a URL, a path or an address is message text, never a name
          // QUOXIDENTITY AS-5: a slot, a session holding one, a sender, a session or agent on this box, another of my orgs.
          // HARD RULE (QUOXON 2026-11-12): a name that cannot be resolved, or a lookup that fails or times out, is
          // refused. It never falls back to the last target (that is how '/say vulcan ...' reached enqrypt).
          const t = await messageTarget(first, { explicit: !last, list });
          if (t.kind === 'refuse') { say(t.message, 'warn'); restoreDraft(`/say ${restArg.trim()}`); return undefined; }
          if (t.kind === 'text') return offerLast();
          return sendToSlot(t.slot, m[2].trim(), { draft: `/say ${restArg.trim()}`, label: t.label || (t.session ? addressLabel(t.slot, t.session) : null) });
        }
        // QUOXON-SAY-CC: one line to several slots; each copy names everyone it went to, so they know who else has it
        // AS-5: each name may be a session or agent; any name that cannot be resolved stops the whole send.
        const list = await slotRowsBounded();
        const each = await Promise.all(to.map(t => messageTarget(t, { explicit: true, list })));
        const bad = each.filter(x => x.kind === 'refuse');
        if (bad.length) { for (const b of bad) say(b.message, 'warn'); restoreDraft(`/say ${restArg.trim()}`); return undefined; }
        const slots = [...new Set(await Promise.all(each.map(x => canonSlot(x.slot, { senders: true }))))];
        const head = `(to ${slots.join(', ')}) `;
        for (const sl of slots) await sendToSlot(sl, head + m[2].trim(), { draft: null });
        return undefined;
      }
      case '/join': { const nm = roomName(restArg); if (!nm) return say('Usage: /join <slot>  (or #<slot>)', 'warn'); return joinRoom(nm); }
      case '/leave': { const nm = roomName(restArg); if (!nm) return say('Usage: /leave <slot>', 'warn'); return leaveRoom(nm); }
      case '/rooms': case '/groups': return showRooms();
      case '/broadcast': case '/page':
        if (cmd === '/broadcast' && sleepIntent(restArg)) queueMicrotask(offerDnd); // never silently: it asks, after the card
        return runBroadcast({ api, kind: cmd === '/page' ? 'page' : 'broadcast', arg: restArg, from: myLabel(), say, card: (m) => dispatch({ type: 'bcard', card: m }), isClosed: () => R.current.closed, confirm: (lines, onYes, o) => BCF.current.ask(lines, onYes, o), resolveTarget: (n) => messageTarget(n, { explicit: true, strict: true }) }); // AS-5: --agents names, this org only
      case '/ack': return runAck({ api, arg: restArg, slot: where.current.slot || null, say });
      case '/send': { // QUOXON-MESH: a local text file into a slot (inline, 64 KB cap, secrets scrubbed on a yes)
        const m = /^(\S+)\s+(.+)$/.exec(restArg || '');
        if (!m) return say('Usage: /send <slot> <file>', 'warn');
        if (!api.slotSay) return say('Slots are not available in this mode.', 'warn');
        return sendFile(m[1].toLowerCase(), m[2]);
      }
      case '/slot': {
        if (!restArg) return say(where.current.slot ? `Slot: ${where.current.slot}` : 'No slot. Use /slot <name> to give this session an address.');
        const slw = restArg.trim().split(/\s+/), sls = subOf('slot', slw[0]); // the words: slash/subcommands.js (the /slot menu)
        if (sls === 'log' && slw[0] === 'log' && (slw.length === 1 || (slw.length === 2 && /^\d+$/.test(slw[1])))) return slotLog(slw[1]);
        if ((sls === 'list' || sls === 'all') && slw.length === 1) return listSlots(sls === 'all'); // owner 2026-10-15: "/slot help" must not check out a slot called help
        if (slw[0] === 'say' && slw.length > 1) return slotSayLater(restArg.trim().slice(3)); // AS-21: a say filed for later
        if (slw[0] === 'compact' && slw.length === 2) return compactSlot(slw[1]); // the same call as quox slot control <slot> compact --wait
        if (!api.checkoutSlot) return say('Slots are not available in this mode.', 'warn');
        const toks = restArg.split(/\s+/);
        const forceCreate = toks.includes('--create');
        const take = toks.includes('--take');
        let nm = toks.find(t => !t.startsWith('--')) || '';
        if (!nm) return say('Usage: /slot <name> [--create] [--take]', 'warn');
        if (!forceCreate) nm = await canonSlot(nm);
        if (!forceCreate && api.slots) { // a name that is not a real slot but is close to one is a typo, not a request to create
          let slots = null;
          try { slots = await api.slots(); } catch { slots = null; }
          if (Array.isArray(slots) && !slots.some(x => String(x.name) === nm)) {
            const near = await nearbyTargets(nm, slots);
            if (near.length) { // owner 2026-10-16: offer, don't instruct. The near misses stay as the line above the card.
              say(`Slot "${nm}" not found. Did you mean: ${near.join(', ')}?`, 'warn');
              R.current.slotCreateAsk = { nm, at: Date.now() };
              return say(slotCreateAskLine(nm), 'ask');
            }
          }
        }
        return takeSlot(nm, take);
      }
      case '/attach': case '/agent': { // /agent arrives here as /attach (see the cmd mapping above)
        const greetThis = takeGreeting(R.current); // read and clear first: an early return below must not leave a quiet flag armed for the next typed /attach
        const fromRestart = Boolean(R.current.attachFromRestart); R.current.attachFromRestart = false; // same rule for the restart flag
        if (!restArg) return say(SN.current.agent ? `Attached to ${SN.current.agent}. /detach returns to Quox chat.` : 'Talking to Quox chat (agent: CommanderQ). Use /attach <agent> to pick one.');
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        if (!api.agents) return say('Agents are not available in this mode.', 'warn');
        const pt = parseTarget(restArg);
        let list;
        try { list = await api.agents(); } catch (e) { return say(`Couldn't check agents: ${listFailure(e, profile)}`, 'warn'); }
        let slots = null;
        if (pt.kind !== 'agent' && api.slots) {
          try { slots = await api.slots(); } catch (e) { if (pt.kind === 'slot') return say(`Couldn't check slots: ${listFailure(e, profile)}`, 'warn'); slots = null; }
        }
        const slotList = Array.isArray(slots) ? slots : [];
        const slotKey = pt.kind === 'agent' ? null : uniqueSquash(pt.name, slotList.map(x => x.name));
        const slotRow = slotKey ? slotList.find(x => String(x.name) === slotKey) : null;
        const m = pt.kind === 'slot' ? { matches: [] } : matchAgent(pt.name, list);
        const slotLive = !!(slotRow && slotRow.holder_session);
        let choice = null; // 'slot' | 'agent'
        if (slotRow && m.agent) choice = pt.kind === 'slot' ? 'slot' : 'agent'; // a bare name that is both defaults to the AGENT; slot: is the explicit override
        else if (slotRow) choice = 'slot';
        else if (m.agent) choice = 'agent';
        if (!choice) {
          // A miss is only "no such agent" when the lists answered; a failed list is the failure, not a not-found.
          if (list?.listError) return say(`Couldn't check agents: ${listFailure(list.listError, profile)}`, 'warn');
          if (api.slots && slots === null && pt.kind !== 'agent') { try { slots = await api.slots(); } catch (e) { return say(`Couldn't check slots: ${listFailure(e, profile)}`, 'warn'); } }
          const near = await nearbyTargets(pt.name, slots, list);
          return say(`No ${pt.kind || 'agent or slot'} called "${pt.name}".${near.length ? ` Did you mean: ${near.join(', ')}?` : ' Try quox agent list.'}`, 'warn');
        }
        const both = !!(slotRow && m.agent);
        if (choice === 'slot') {
          if (!api.slotSay) return say('Talking to a slot is not available in this mode.', 'warn');
          SN.current.agent = null; SN.current.slotTarget = slotRow.name; DC.current.detach();
          where.current = { ...where.current, agent: SN.current.baseAgent }; bump(x => x + 1);
          const host = slotRow.holder_identity ? String(slotRow.holder_identity).replace(/^resident:/, '') : (slotRow.host_name || slotRow.hostname || null); // RESTORE-TUI: a named host from an older server row still shows
          const lbl = `slot ${slotRow.name}${host ? ` (${host})` : ''}`;
          const alt = both ? ` To pick the agent instead: /attach agent:${pt.name}` : '';
          // a restart re-attaching silently sent the owner's plain questions to the slot (2026-11-11): say so, plainly
          if (!pt.rest && fromRestart) return say(`Still attached to ${slotRow.name}${slotRow.holder_session ? ` (${slotRow.holder_session})` : ''}: plain text goes there. /detach to talk to Quox.`, 'warn');
          if (!pt.rest) return say(`Attached to ${lbl}. Your next messages go to it. /detach returns to Quox chat.${alt}`, 'ok');
          const r = await api.slotSay(slotRow.name, pt.rest, { from: myLabel(), fromSlot: where.current.slot || null });
          if (!r.ok) return say(`Attached to ${lbl}, but the message was not sent: ${r.message}`, 'warn');
          return say(`Attached to ${lbl}. Sent: ${pt.rest}${alt}`, 'ok');
        }
        SN.current.slotTarget = null;
        SN.current.agent = m.agent.id; where.current = { ...where.current, agent: m.agent.id }; bump(x => x + 1);
        DC.current.attach(m.agent.id, { greet: greetThis }).then(() => { const n = DC.current.takeArtNotice() || DC.current.narrowNotice({ cols, rows: termRows(stdout) ?? 24 }); if (n) say(n, 'warn'); });
        // a restart re-attaching an agent printed nothing either (2026-11-12 00:29): same notice as the slot path
        say(`Attached to ${m.agent.id}. Your next turns go to it. /detach returns to Quox chat.`, 'ok');
        if (!pt.rest && fromRestart) say(`Still attached to ${m.agent.id}: plain text goes there. /detach to talk to Quox.`, 'warn');
        if (both && pt.kind !== 'agent') say(`${pt.name} is also a slot: /attach slot:${pt.name} for that`, 'warn');
        if (pt.rest) { dispatch({ type: 'user', text: pt.rest }); remember(pt.rest); runTurn(pt.rest); }
        return undefined;
      }
      case '/evidence': case '/ward': case '/volt': {
        for (const l of await runEvidenceCommand({ cmd, api, conversationId: S.current.ctx?.conversationId, cols })) say(l.text, l.tone);
        return undefined;
      }
      case '/envelope': case '/envelopes': case '/aee': { // pointers to /proof (the envelope ids) and /evidence (the bundle)
        say('Envelope ids are what /proof lists; /evidence exports them all as a signed bundle.', 'dim');
        return command(`/proof${restArg ? ` ${restArg}` : ''}`);
      }
      case '/peek': { // PEEK: the same lookup as `quox peek <id>`, in this window's org
        const pid = restArg.trim().split(/\s+/)[0] || '';
        if (!api.peek) return say('Peek is not available in this mode. In a terminal: quox peek <id>', 'warn');
        if (!pid) return say('Usage: /peek <id>. An envelope, inbox item, objective, workflow run, WARD receipt or agent id.', 'warn');
        let pr;
        try { pr = await api.peek(pid); } catch (e) { return say(`Peek failed: ${listFailure(e, profile)}`, 'warn'); }
        if (pr?.hit) return dispatch({ type: 'object', obj: { type: 'peek', data: pr } }); // a boxed card: the label column survives
        for (const l of peekIdLines(pr)) say(whole(l.text), l.tone === 'ok' ? undefined : l.tone || undefined);
        return undefined;
      }
      case '/oculus': { // AS-13: the OCULUS lane in this window (oculusLane.js)
        const w = restArg.trim();
        const opts = oculusWatchPath ? { path: oculusWatchPath } : {};
        // quox#2222 (owner 2026-12-14): "at best we should be forwarding observations, like /observe but automatically
        // sharing the chat activity with the OCULUS session". on = each finished exchange here is posted, quietly, to
        // the oculus slot (the /observe transport); it never opens the lane or takes the input. off = stop (and close
        // the lane if it is open).
        if (/^on$/i.test(w)) {
          if (!api.slotSay) return say('Sharing with OCULUS is not available in this mode.', 'warn');
          R.current.oculusFwd = { on: true, fails: 0 };
          return say(OCULUS_FWD_ON, 'ok');
        }
        if (/^off$/i.test(w)) {
          const wasFwd = Boolean(R.current.oculusFwd?.on); R.current.oculusFwd = null;
          const wasLane = OC.current.isOpen(); if (wasLane) OC.current.close();
          return say(`${wasFwd ? 'OCULUS off: this conversation is no longer shared with it.' : 'OCULUS was not on for this conversation.'}${wasLane ? ' The OCULUS lane is closed too.' : ''}`, wasFwd || wasLane ? 'ok' : 'dim');
        }
        if (/^close$/i.test(w)) { if (!OC.current.isOpen()) return say('The OCULUS lane is not open.', 'dim'); OC.current.close(); return say('OCULUS lane closed. Its conversation is kept for this window: /oculus reopens it.', 'ok'); }
        const am = /^ask(?:\s+([\s\S]*))?$/i.exec(w);
        if (am) { // quox#2222: a one-shot question, printed once; no lane, input stays here
          const q = String(am[1] || '').trim();
          if (!q) return say('Usage: /oculus ask <question>. One answer from OCULUS, printed here; typing stays on this conversation.', 'warn');
          say('Asking OCULUS…', 'dim');
          const ar = await askOculusOnce(api, q);
          if (!ar.ok) return say(ar.line, 'warn');
          dispatch({ type: 'note', text: `OCULUS: ${q.replace(/\s+/g, ' ')}\n${ar.text}\n· one answer from OCULUS, not added to this conversation`, tone: 'aside' });
          return undefined;
        }
        const wm = /^watch(?:\s+([\s\S]*))?$/i.exec(w);
        if (wm) { // AS-13: the OCULUS watcher switch (the plan's /oculus watch A B), the same checks as quox oculus on
          const pw = parseWatchArgs(wm[1]);
          if (pw.kind === 'usage') return say(pw.message, 'warn');
          if (pw.kind === 'status') return say(watchStatusLine(readOculusWatch(opts.path)), 'dim');
          if (pw.kind === 'off') return say(oculusOff(opts).line, 'ok');
          if (!api.oculusAttachStatus || !api.whoAmI) return say('OCULUS watching is not available in this mode. In a terminal: quox oculus on', 'warn');
          let r;
          try {
            r = await oculusOn({ ...opts, names: pw.names, agent: WHO.current.agentLogin !== false, readAttach: () => api.oculusAttachStatus(), readMe: () => api.whoAmI() });
          } catch (e) { return say(`${e?.what || 'OCULUS watch'} failed: ${e?.status ? `HTTP ${e.status}` : (e?.message || 'failed')}. Nothing was changed.`, 'warn'); }
          return say(r.line, r.ok ? 'ok' : 'warn');
        }
        const wasOpen = OC.current.isOpen();
        if (!w || /^open$/i.test(w)) {
          OC.current.focus();
          say(`OCULUS lane ${wasOpen ? 'focused' : 'open'}: plain text goes to OCULUS. Ctrl+] or Esc returns to the main conversation; /oculus off closes it.`, 'ok');
          await OC.current.open();
          return undefined;
        }
        if (!wasOpen) await OC.current.open();
        await OC.current.ask(w);
        return undefined;
      }
      case '/aside': { // ASIDE: no tools, no conversation id; the answer is a separate read-only block
        const q = restArg.trim();
        if (!api.aside) return say('Asides are not available in this mode. In a terminal: quox aside "<question>"', 'warn');
        if (!q) return say('Usage: /aside <question>. A read-only side question: no tools, not added to this conversation.', 'warn');
        say('Asking on the side (read only, no tools)…', 'dim');
        let ar;
        try { ar = await api.aside(q, turnsFromItems([...S.current.history, ...S.current.blocks])); } catch (e) { return say(`Aside failed: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}. Nothing was changed.`, 'warn'); }
        dispatch({ type: 'note', text: asideNoteText(q, ar.text, ar), tone: 'aside' });
        return undefined;
      }
      case '/hosts': {
        if (subOf('hosts', String(restArg || '').split(/[^\w-]/)[0]) === 'add') { for (const l of await hostLines()) say(l); return undefined; }
        say('To see the hosts your Quox knows: quox fleet hosts (in a terminal).');
        return say('To add one, no AI needed: /hosts add');
      }
      case '/login': { // /login <name> for a profile that is already signed in: switch this window to it (PROFILE-SWITCH)
        const ln = restArg.trim().split(/\s+/)[0] || '';
        if (ln && ln !== profile && humanProfiles.includes(ln)) return switchTo(ln);
        LI.current.open(); return undefined;
      }
      case '/profile': {
        const pn = restArg.trim().split(/\s+/)[0] || '';
        if (pn && pn !== 'list') return switchTo(pn);
        const others = humanProfiles.filter(x => x !== profile);
        say(`This window is ${profile} (${agentLogin ? 'agent login' : 'human login'}).${others.length ? ` Switch with ${others.map(o => `/profile ${o}`).join(' or ')}.` : ' No other signed-in profile on this machine: /profile <name> offers to sign one in.'}`);
        // PROFILE-CHOOSER: one list of profiles and this login's orgs; a pick changes THIS window only.
        let orgList = [], orgNote = null;
        if (api.orgs) { try { orgList = await Promise.race([api.orgs(), new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 5000))]); } catch (e) { orgNote = `Orgs not listed: ${listFailure(e, profile)}`; } }
        const prow = profileChooserRows({ current: WHO.current.profile, humanProfiles, loginCandidates, orgs: orgList, orgId: R.current.orgId ?? api.orgId?.() ?? null });
        if (orgNote) say(orgNote, 'warn');
        if (prow.length < 2) return undefined;
        PK.current.open({ title: 'Switch profile or org (this window only)', rows: prow, sel: 0, hint: '↑↓ select · Enter switch (an org asks first) · Esc cancel', onPick: (row) => {
          const p = row?.pick || {};
          if (p.profile) return p.profile === WHO.current.profile ? say(`This window is already ${p.profile}.`, 'dim') : switchTo(p.profile);
          if (p.login) return switchTo(p.login);
          if (p.org) return p.org.id === (R.current.orgId ?? api.orgId?.() ?? null) ? say(`Already in ${p.org.name}.`, 'dim') : command(`/org switch ${p.org.slug || p.org.id}`);
          return undefined;
        } });
        return undefined;
      }
      case '/connect': {
        if (BL.current) return say(BL.current, 'warn');
        if (!restArg) {
          if (!api.connections) return say('Connections are not available in this mode.', 'warn');
          const [vault, caps] = await Promise.all([api.connections(), api.capabilities ? api.capabilities() : null]);
          for (const [t, tone] of connectionLines(vault, caps)) say(whole(t), tone);
          // LAZY-AI-CLI: no Claude Code on this server = the Claude sign-in cannot work yet; offer it as a y/N card here
          if (api.providerCliStatus && missingTools(await api.providerCliStatus()).includes('claude-code')) { R.current.installQueue = []; return offerInstall('claude-code'); }
          return undefined;
        }
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        if (/^(yes|no)$/i.test(restArg.trim())) { // answers the private-network card
          const offer = R.current.lanOffer; R.current.lanOffer = null;
          if (!offer) return say('Nothing to confirm. Run /connect again.', 'warn');
          if (/^no$/i.test(restArg.trim())) return say('Left blocked. Nothing was changed.');
          const c = await confirmLanAllow(api, offer);
          for (const [t, tone] of c.lines) say(t, tone);
          // Z2H-R4: a LAN provider always arrives here; adopt it like the direct path does.
          if (c.ok && offer.providerId) await adoptConnected(offer.providerId, { host: c.host, model: c.model });
          return undefined;
        }
        const pv = providerFor(arg);
        if (pv?.url && pv.id !== 'ollama') { // B5: LM Studio / vLLM / custom: probed server side, then saved (custom may need a key)
          const rest = restArg.replace(/^\S+\s*/, '');
          say(`Checking the URL from the server…`);
          const r = await connectCompatFlow(api, pv.id, rest);
          for (const [t, tone] of r.lines) say(whole(t), tone);
          R.current.lanOffer = r.lanOffer ? { ...r.lanOffer, providerId: pv.id } : null;
          if (r.needsKey) CN.current.openCustom(r.extra);
          else if (r.ok) { await adoptConnected(pv.id, { host: r.host, model: r.model }); await CN.current.askConsent(pv.type); }
          return undefined;
        }
        if (pv?.url) { // B3: Ollama takes a URL, probed and saved server side
          { const u = parseOllamaArg(restArg.replace(/^\S+\s*/, '')).url; if (u) say(`Checking ${u} from the server…`); }
          const r = await connectOllamaFlow(api, restArg.replace(/^\S+\s*/, ''));
          for (const [t, tone] of r.lines) say(t, tone)  /* Z2H-R3: notes wrap; clipping cut the egress message at "localho…" */;
          R.current.lanOffer = r.lanOffer ? { ...r.lanOffer, providerId: 'ollama' } : null;
          if (r.privateAsk) CN.current.askPrivate(r.privateAsk, async (c) => { if (c.ok) await adoptConnected('ollama', { host: c.host, model: c.model }); }); // #1288: y/N for this one address
          if (r.ok) await adoptConnected('ollama', { host: r.host, model: r.model });
          return undefined;
        }
        CN.current.open(arg);
        return undefined;
      }
      case '/model': {
        const sub = parseModelSub(restArg);
        const handled = MM.current.handle(sub);
        if (handled) return handled;
        if (sub.kind === 'pass') MP.current.touched = true;
        if (!api.connections) return say('Model choice is not available in this mode.', 'warn');
        // One provider status for /model, /connect, /doctor, /capabilities: the server's capabilities, vault for detail.
        const [res, caps] = await Promise.all([api.connections(), api.capabilities ? api.capabilities() : null]);
        if (sub.kind === 'list' || !restArg) {
          for (const [t, tone] of modelLines(res, MC.current, caps)) say(whole(t), tone);
          return undefined;
        }
        let r = selectModel(res, restArg, caps);
        // LAZY-AI-CLI: the Claude sign-in runs through the claude binary; no binary on this server = offer to install it now
        if ((r.choice?.via === 'subscription' || /^(claude-cli|claude-subscription|subscription|claude-code)\b/i.test(String(restArg).trim())) && api.providerCliStatus) {
          const st = await api.providerCliStatus();
          if (missingTools(st).includes('claude-code')) { R.current.installQueue = []; return offerInstall('claude-code'); }
        }
        let installed = null;
        if (r.ok && r.choice?.provider === 'ollama' && api.ollamaModels) { // B3: check against what that Ollama has installed
          r = selectOllamaModel(await api.ollamaModels(), r.choice.model || null);
          if (r.models) installed = ollamaModelRows(r.models, r.current || r.choice?.model);
        }
        if (r.ok && r.choice?.via === 'subscription') { // QUOXON-MODEL: Claude CLI family aliases, no list to fetch
          if (r.choice.model) r = selectSubscriptionModel(r.choice);
        } else if (r.ok && (r.choice?.provider === 'openai' || r.choice?.provider === 'anthropic') && api.providerModels) {
          // QUOXON-MODEL: live model list (server cached 1 h, refreshed now); no hardcoded lists to go stale
          const row = CHOICES.find(x => x.provider === r.choice.provider && !x.via);
          const d = selectDiscoveredModel(await api.providerModels(r.choice.provider, { refresh: true }), r.choice, row);
          r = d.ok && r.tone === 'warn' && !d.models ? { ...d, text: `${d.text} ${r.text}`, tone: 'warn' } : d;
          if (r.models) installed = compatModelRows(r.models, r.current || r.choice?.model);
        }
        if (r.ok && byId(r.choice?.provider)?.compat && api.compatModels) { // B5: check against the provider's own /models
          r = selectCompatModel(await api.compatModels(r.choice.provider), r.choice.provider, r.choice.model || null);
          if (r.models) installed = compatModelRows(r.models, r.current || r.choice?.model);
        }
        if (r.ok) {
          MC.current = r.choice; api.setModelChoice?.(r.choice);
          dispatch({ type: 'ctx', ctx: { provider: null, model: null, endpoint: null } }); // the status line shows the new ask until the server answers
        }
        say(r.text, r.tone);
        if (installed) for (const [t, tone] of installed) say(whole(t), tone);
        return undefined;
      }
      case '/row': return RW.current.handle(restArg);
      case '/qpe': { // TUI-QPE: how many proof engine rows show (a CLI setting)
        const r = qpeCommand(restArg, api.settings?.() || {});
        if (r.detail) { // QPE-SCOREBOARD: the expanded view, from the QPE row's own producer
          const dc = qpeDetailCmd(RW.current.view());
          if (!dc) return say('No QPE row to read. Add one: quox rows add qpe --cmd "quox-qpe-row all --json" --label QPE', 'warn');
          say(r.text);
          runShell(dc).then((out) => { const ls = String(out).split('\n').filter((l) => l.trim()); if (!ls.length) say('QPE detail: no output', 'warn'); for (const l of ls.slice(0, 30)) say(l); })
            .catch((e) => say(`QPE detail: ${e.message}`, 'error'));
          return undefined;
        }
        if (r.save != null) { api.saveSetting?.('qpeRows', r.save); bump(n => n + 1); }
        return say(r.text, r.tone);
      }
      case '/deck': { // provided by the quoxdeck extension when loaded; otherwise says where it comes from (the registry entry carries ext)
        if (await extDispatch(cmd, restArg)) return undefined;
        const dw = restArg.trim().split(/\s+/)[0];
        if (dw && dw !== 'on') return say('/deck comes from the quoxdeck extension, which is not loaded. /deck on loads it.', 'warn');
        const lr = await DK.current.load('quoxdeck'); // LAZY PATH: not loaded -> find out why and OFFER (y/N), never a raw build error
        if (lr.ok) { extAdd('quoxdeck'); say(lr.text, 'ok'); return undefined; }
        const offer = await deckOffer({ isInstalled: async () => !lr.notFound });
        if (!offer) return say(lr.text, 'warn');
        if (!offer.steps) return say(offer.text, 'warn');
        R.current.deckAsk = { offer, at: Date.now() };
        return ask(offer.question, { action: offer.steps.map(s => s.cmd).join(' && '), reason: 'sudo, if shown, asks for your own password in this terminal' });
      }
      case '/ext': { // EXTENSIONS: /ext list|on|off|tab|set|settings <name>
        const parts = restArg.trim().split(/\s+/).filter(Boolean);
        const [w0, nm] = parts;
        const w = subOf('ext', w0); // the words: slash/subcommands.js (the /ext menu)
        const list = readExtList();
        if (!w0 || w === 'list') {
          if (!list.length) return say('No extensions listed. Install one (npm i -g <pkg>) and list it: quox ext add <pkg>.');
          return say(list.map(x => `${x.name}: ${DK.current.isLoaded(x.name) ? `on (found: ${DK.current.where(x.name)})` : DK.current.failure(x.name) ? `failed: ${DK.current.failure(x.name)}` : x.enabled ? 'listed, not loaded' : 'off'}`).join('\n'));
        }
        if ((w === 'on' || w === 'off') && nm) {
          if (w === 'on') { if (!list.some(x => x.name === nm)) extAdd(nm); else extSetEnabled(nm, true); await extLoad(nm, false); return undefined; }
          extSetEnabled(nm, false); const r = DK.current.unload(nm); return say(r.text, 'ok');
        }
        if (w === 'tab') { // focus a panel; off collapses; alone cycles
          if (nm === 'off') { DK.current.hidePanel(); return say('Extension panel closed.'); }
          if (!nm) { const n = DK.current.cycle(); return n ? say(`${n} panel focused. Esc returns to the composer.`, 'ok') : say('No extension has a panel. /ext list', 'warn'); }
          const r = DK.current.focusPanel(nm); return say(r.text, r.ok ? 'ok' : 'warn');
        }
        if (w === 'settings' && nm) {
          const r = DK.current.settingsInfo(nm); if (!r.ok) return say(r.text, 'warn');
          return say(r.defs.map(d => `${d.key} = ${JSON.stringify(r.values[d.key])}  (${d.type}${d.choices ? `: ${d.choices.join('|')}` : ''}, default ${JSON.stringify(d.default)})  ${d.help}`).join('\n'));
        }
        if (w === 'set' && nm && parts.length >= 4) {
          const r = DK.current.setSetting(nm, parts[2], parts.slice(3).join(' ')); return say(r.text, r.ok ? 'ok' : 'warn');
        }
        return say('Usage: /ext list | on|off <name> | tab [<name>|off] | settings <name> | set <name> <key> <value>', 'warn');
      }
      case '/watch': return KC.current.watch(restArg);
      case '/automate': return KC.current.automate(restArg);
      case '/crystallize': return KC.current.crystallize(restArg);
      case '/undo': return UW.current.undo(restArg);
      case '/wish': return UW.current.wish(restArg);
      case '/capabilities': {
        if (!api.capabilities) return say('Capabilities are not available in this mode.', 'warn');
        const res = await api.capabilities();
        if (restArg && res.ok) {
          const c = findCapability(restArg, res);
          if (!c) return say(`Nothing called "${restArg}". /capabilities lists them.`, 'warn');
          say(whole(`${c.name}: ${c.intent}`));
          say(whole(`Proof: ${c.evidence || 'not stated'}`));
          return say(whole(offerFor(c.id, res) || `✔ ${c.name} is ready here.`), c.availability === 'installed' ? 'ok' : 'warn');
        }
        for (const [t, tone] of capabilityLines(res)) say(whole(t), tone);
        return undefined;
      }
      case '/workflow': case '/crystal': case '/memory': case '/proof': case '/reconcile': case '/fleet': case '/prove': case '/replay': return undefined; // answered above (runObjectCommand)
      case '/agents': return undefined; // answered above (picker, tools, card)
      case '/which': return showWhich(arg);
      case '/detach': {
        const hadAgent = Boolean(SN.current.agent);
        const left = SN.current.agent || SN.current.slotTarget || null;
        SN.current.agent = null; SN.current.slotTarget = null; where.current = { ...where.current, agent: SN.current.baseAgent }; bump(x => x + 1);
        DC.current.detach();
        say(detachNotice(left, where.current.agent)); // from where.current.agent, the status line's own source, so the two never disagree
        const g = detachGreeting({ settings: api.settings?.() || {}, env, rows: termRows(stdout), chromeH: chromeH.current ?? 10, hadAgent }); // dragons on: the Q dragon greets the return
        if (g?.clip) { playDragon(g.clip, undefined); bump(n => n + 1); } else if (g?.note) say(g.note, 'dim');
        return true;
      }
      case '/orchestrator': return orchestratorCmd(restArg); // quoxai/quox#1819 slice 2
      case '/session': { // AS-13 (owner 2026-11-18): the singular, for connect and peek only
        const sv = parseSessionsVerb(restArg);
        if (sv && (sv.verb === 'connect' || sv.verb === 'peek')) return sessionsVerb(sv);
        return say('Usage: /session connect <name>  ·  /session peek <name>  (everything else: /sessions)', 'warn');
      }
      case '/rally': return rallyAsk(restArg); // QUOXIDENTITY AS-19
      case '/sessions': {
        const sv = parseSessionsVerb(restArg); // AS-5: peek|attach|kill|stop <name>; the words are subOf('sessions', ...) in slash/sessionsCmd.js
        if (sv) return sessionsVerb(sv);
        // SESSIONS (owner 2026-10-15): name and where first; ids only with `refs`.
        const flags = new Set(String(restArg || '').toLowerCase().split(/\s+/).filter(Boolean).map(w => subOf('sessions', w) ?? w));
        flags.delete('pick'); // AS-20: the attach picker's own listing, never a typed word // the words: slash/subcommands.js
        if (flags.has('stalls')) { // quoxai/quox#1819: read only, this host's tmux; `/sessions stalls 45` sets the quiet minutes
          const over = localSessions || {};
          let native = [];
          try { native = over.native ? await over.native() : await readNativeAsync(); } catch { native = []; }
          const mins = String(restArg || '').trim().split(/\s+/).slice(1).find(w => /^\d+$/.test(w));
          const walkNow = String(restArg || '').trim().split(/\s+/).slice(1).some(w => /^walk(through)?$/i.test(w));
          const listAll = String(restArg || '').trim().split(/\s+/).slice(1).some(w => /^all$/i.test(w));
          // CLI-QUOXON-13 (owner 2026-12-06: "just idles"): lead with the sessions that need a person; idle and quiet fold
          // into one line (`/sessions stalls all` lists them). Each call reads tmux and claude agents again, no cache.
          const q = quietMinOf(mins);
          const res0 = q == null ? null : gatherStalls({ quietMin: q }, { ...over, native: () => native });
          if (res0 && !res0.error && res0.stalled.length) {
            const res = { ...res0, stalled: promptAges(res0.stalled, { native, nowS: (over.now ? over.now() : new Date()).getTime() / 1000, ...(over.stuckAlert ? { stuckAlert: over.stuckAlert } : {}) }) };
            const needs = res.stalled.filter(s => NEEDS_YOU.has(s.reason));
            if (walkNow && stallWalkOk()) return stallWalkStart(res.stalled, 'stalls');
            (listAll ? stallReportLines(res) : stallNeedsYouLines(res)).map(l => String(l).replace(/\bquox sessions /g, '/sessions ')).forEach((l, i) => say(whole(l), i === 0 ? 'accent' : 'plain'));
            if (!stallWalkOk() || (!listAll && !needs.length)) return undefined; // a person only; nothing waiting on you, nothing to walk
            if (askOpen()) return undefined; // never over an open ask
            R.current.sessionsAsk = { verb: 'stallwalk', stage: 'offer', stalled: res.stalled, at: Date.now() };
            return say(askText(`${stallSummary(res.stalled)}. Walk them one at a time?`, { keys: 'y walk · n done', action: 'walk the stalled sessions one at a time' }), 'ask');
          }
          const st = stallsLines({ quietMin: mins }, { ...over, native: () => native });
          st.lines.forEach((l, i) => say(whole(l), st.code !== 0 ? 'warn' : i === 0 ? 'accent' : 'plain'));
          return undefined;
        }
        if (api.sessionsIndex) {
          try {
            // AS-5 (pick by number): each actionable row gets a number; what they meant is kept for this window.
            const raw = await sessionsListing(flags);
            const { lines, targets } = numberLines(raw); // AS-22: the numbers are the rows shown
            R.current.sessionsPick = { targets, at: Date.now(), picker: false, flags };
            for (const l of lines) say(l.row ? rowLine(l.text) : whole(l.text), l.tone);
          } catch (e) { dispatch({ type: 'error', text: `sessions: ${e.status ? `HTTP ${e.status}: ` : ''}${e.message}` }); }
          return undefined;
        }
        if (!api.conversations) return say('Sessions are not available in this mode.', 'warn');
        try {
          const rows = await api.conversations(); const names = loadNames(namesPath);
          if (!rows.length) return say('No recent conversations.');
          for (const r of rows) say(whole(`${names[r.id]?.name || r.title || '(untitled)'}  ${r.updated_at ? `· ${String(r.updated_at).slice(0, 16).replace('T', ' ')}` : ''}${flags.has('refs') ? `  · ${r.id}` : ''}`));
        } catch (e) { dispatch({ type: 'error', text: `sessions: ${e.message}` }); }
        return undefined;
      }
      case '/restore': { // QUOXON restore: the plan (a read); `/restore go` starts rows as this person (core/sessionRestore.js)
        say('Reading what was running before the last boot…', 'dim');
        restoreCmd(restArg, { agentLogin: WHO.current.agentLogin !== false, say: (t, tone) => say(clip(t, cols - 4), tone), deps: restoreDeps || { ...(typeof api.restorePoints === 'function' ? { fetchRecord: (host) => api.restorePoints(host) } : {}), ...(api.slots && api.checkoutSlot ? { slotRows: () => api.slots(), takeSlot: (slot, session) => api.checkoutSlot(slot, session, { take: true }) } : {}) } }) // AS-18: the durable record, as the CLI; owner 2026-11-20: the recorded slot follows the current name
          .catch((e) => say(`restore: ${e && e.message ? e.message : 'failed'}`, 'warn'));
        return undefined;
      }
      case '/progress-report': return progressReport(restArg); // QUOXIDENTITY AS-20, read only
      case '/active': {
        const words = String(restArg || '').toLowerCase().split(/\s+/).filter(Boolean);
        const kinds = words.map(w => subOf('active', w)); // the words: slash/subcommands.js
        const filter = kinds.find(k => k && k !== 'all') || null;
        if (kinds.some(k => !k)) return say('Usage: /active [sessions|slots|agents] [all]', 'warn');
        if (!api.sessionsIndex) return say('Active is not available in this mode.', 'warn');
        try {
          let unread = null; if (api.slots) { try { unread = new Map((await api.slots()).map((x) => [x.name, x.unread_count || 0])); } catch { /* the count is a nicety */ } }
          for (const l of activeRows(await api.sessionsIndex(), { filter, cols, unread })) say(l.text, l.tone); // TUI-UX: one wrapped row per session, never clipped
        } catch (e) { say(`active: ${e.status ? `HTTP ${e.status}: ` : ''}${e.message}`, 'warn'); }
        return undefined;
      }
      case '/quit': case '/exit': {
        const midTurn = Boolean(S.current.turn);
        if (!leaveArmed('quit')) return undefined;
        if (!runsLeaveArmed('exit')) return undefined;
        R.current.leaveAsk = null;
        return exit(midTurn ? 30 : 0); // mid-turn: let the "keeps working" line paint first
      }
      case '/restart': {
        if (!onRestart) return say('Restart is not available in this mode.', 'warn');
        if (subOf('restart', arg) === 'auto') { // /restart auto [on|off]: bare toggles
          const v = String(restArg.split(/\s+/)[1] || '').toLowerCase();
          if (v && v !== 'on' && v !== 'off') return say('Usage: /restart auto [on|off]', 'warn');
          const a = AR.current; a.on = v ? v === 'on' : !a.on;
          if (!a.on) { clearTimeout(a.timer); a.timer = null; }
          api.saveSetting?.('restartAuto', a.on); bump(n => n + 1);
          return say(a.on ? 'Auto-restart is on. When a newer quox is installed and you are idle, this client restarts into the same conversation.' : 'Auto-restart is off.', a.on ? 'accent' : 'dim');
        }
        if (!leaveArmed('restart')) return undefined;
        R.current.leaveAsk = null;
        return doRestart();
      }
      case '/update': return updateCommand();
      case '/demo': {
        if (!leaveArmed('demo')) return undefined;
        if (!runsLeaveArmed('exit')) return undefined;
        R.current.leaveAsk = null;
        if (!onDemo) return say('/demo needs the terminal client.', 'warn');
        say('Starting the demo (autoplay, nothing real runs). Quit it to come back.', 'dim');
        onDemo();
        return exit(30);
      }
      case '/gripe': case '/gripe!': {
        if (!api.gripe) return say('/gripe is not available in this mode.', 'warn');
        const pending = R.current.pendingGripe && Date.now() - R.current.pendingGripe.at < 120000 ? R.current.pendingGripe.text : null;
        const text = restArg || (cmd === '/gripe!' ? pending : null);
        if (!text) return say(cmd === '/gripe!' ? 'Nothing to file. /gripe <text> first, or /gripe! <text>.' : 'Usage: /gripe <what is wrong>  (/gripe! <text> files without asking)', 'warn');
        if (cmd === '/gripe') { // ask first: filing makes a public-ish issue
          R.current.pendingGripe = { text, at: Date.now() };
          const nl = text.split('\n').length;
          say(`${gripeLead} File this as a GitHub issue via GRIPE? "${whole(text.split('\n')[0])}"${nl > 1 ? ` (+${nl - 1} more lines, all of it is filed)` : ''}`);
          return say('/gripe! files it · /gripe <new text> replaces it · anything else leaves it unfiled', 'dim');
        }
        R.current.pendingGripe = null;
        say('Filing via GRIPE…', 'dim');
        const g = await api.gripe(text.slice(0, 4000), { yes: true });
        if (!g.ok && g.queued) return say(`${g.saved || "Saved; I'll file it when Quox answers again (/gripes shows the queue)"}  (${whole(g.message)})`, 'warn');
        if (!g.ok) return say(gripeFailedLine(text, g.message), 'warn');
        if (!g.superseded && g.response && !g.url) for (const l of String(g.response).split('\n').filter(Boolean).slice(0, 6)) say(whole(l), 'dim');
        for (const n of g.notes || []) {
          if (n.kind === 'created') { say(gripeFiledLine(n.url, text)); say(n.url, 'dim'); }
          else say(whole(n.text), n.kind === 'warn' ? 'warn' : 'dim');
        }
        if (g.url) gripeSweep.current(); // Quox just answered: file anything saved earlier
        return undefined;
      }
      case '/outbox': { // SLOT-OUTBOX: messages saved while QuoxCORE did not answer
        const [ob0, ...rest] = restArg.trim().split(/\s+/).filter(Boolean);
        const sub = ob0 && (subOf('outbox', ob0) ?? ob0); // the words: slash/subcommands.js
        const rows = () => OB.current.list({ profile });
        if (!sub) {
          const list = rows();
          if (!list.length) return say('Outbox is empty. A /say that fails because QuoxCORE is not answering waits here and is sent when it answers.', 'dim');
          say(`Outbox: ${list.length} message${list.length === 1 ? '' : 's'}. /outbox send retries now, /outbox drop N removes one.`, 'dim');
          list.forEach((it, i) => {
            const t = new Date(it.created_at); const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
            const st = it.status === 'queued' ? '⏸ queued' : it.status === 'sending' ? '◐ sending' : it.status === 'unsure' ? '⚠ may already be delivered (/outbox send retries)' : `✖ refused (${it.error || 'refused'})`;
            say(`${i + 1}. ${it.slot} · ${hm} │ ${whole(String(it.text).replace(/\s+/g, ' '))} │ ${st}`, it.status === 'queued' ? 'dim' : 'warn');
          });
          return undefined;
        }
        if (sub === 'drop') {
          const n = Number(rest[0]);
          if (!Number.isInteger(n) || n < 1) return say('Usage: /outbox drop N  (N is the number /outbox shows)', 'warn');
          const it = OB.current.drop(n, { profile });
          return say(it ? `Dropped the message to ${it.slot} (${whole(String(it.text).replace(/\s+/g, ' '))}); it will not be sent.` : `No message ${n} in the outbox. /outbox lists them.`, it ? 'ok' : 'warn');
        }
        if (sub === 'send') {
          if (!rows().length) return say('Outbox is empty.', 'dim');
          const r = await flushOutbox({ explicit: true });
          if (r.busy) return say('A send is already in progress.', 'dim');
          if (r.pending > 0) say(`QuoxCORE is still not answering (${r.pending} queued). They will be sent when it does.`, 'warn');
          else if (!r.sent.length && !r.failed.length) say('Nothing to send.', 'dim');
          return undefined;
        }
        return say('Usage: /outbox  |  /outbox drop N  |  /outbox send', 'warn');
      }
      case '/gripes': {
        if (!api.gripes) return say('/gripes is not available in this mode.', 'warn');
        const rows = api.gripes();
        if (!rows.length) return say('No queued or recent gripes. /gripe! files one.', 'dim');
        const queued = rows.filter(g => g.status === 'queued').length;
        say(`Gripes: ${queued} waiting to be filed, ${rows.length - queued} recent`, 'dim');
        for (const g of rows.slice(-12)) {
          const where = g.status === 'filed' ? g.url : g.status === 'queued' ? 'queued, will retry' : g.status === 'expired' ? 'not filed (gave up after 24 h)' : `not filed (${g.error || 'refused'})`;
          say(`${g.status === 'filed' ? '✔' : '◐'} ${whole(g.text)} │ ${where}`, g.status === 'filed' ? 'ok' : 'warn');
        }
        return undefined;
      }
      case '/context':
        if (subOf('context', arg)) { // the words: slash/subcommands.js
          SCX.current.on = subOf('context', arg) === 'on';
          bump(n => n + 1);
          return say(SCX.current.on ? 'Terminal context on: each message carries what this screen shows (2 KB max, secrets masked).' : 'Terminal context off for this session: Quox no longer sees your roster, approvals, commands or notices.');
        }
        return showPanel('/context');
      case '/status': case '/cost': case '/usage':
        return showPanel(cmd === '/usage' ? '/cost' : cmd);
      case '/doctor': {
        if (!api.doctorChecks) return say('/doctor is not available in this mode.', 'warn');
        say('Running the quox doctor checks…', 'dim');
        const [plat, chat] = await Promise.all([api.doctorChecks().then(c => ({ c }), e => ({ e })), chatChecks(api)]);
        const empty = !plat.e && (!Array.isArray(plat.c) || !plat.c.length); // a run that produced no rows is a failure to say, not a blank panel
        return help(doctorModel(Array.isArray(plat.c) ? plat.c : [], chat, plat.e ? (plat.e.message || 'failed') : empty ? 'the doctor checks returned no results' : null));
      }
      case '/server': {
        if (!api.serverStatus) return say('/server is not available in this mode.', 'warn');
        say('Reading the server status…', 'dim');
        const st = await api.serverStatus().then(r => r, e => ({ ok: false, error: e?.message || 'failed' }));
        if (!st.ok) return say(`No server status: ${st.error}`, 'warn');
        help(st.rows);
        return say('Change it from a terminal: quox server update --dry-run shows the plan first (also rollback, uninstall, doctor, diag).', 'dim');
      }
      case '/claude': { // QUOXON terminal login: the server's own Claude sign-in; the same calls and words as quox provider login|status|logout claude (claudeLogin.js)
        if (!api.claudeStatus) return say('/claude is not available in this mode.', 'warn');
        const cl = parseClaudeArg(restArg);
        const sayAll = (ls) => { for (const [t, tone] of ls) say(t, tone || undefined); };
        if (cl.kind === 'usage') return say(CLAUDE_USAGE, 'warn');
        if (cl.kind === 'status') return sayAll(claudeStatusLines(await api.claudeStatus(), { cmd: CLAUDE_LOGIN_SLASH }));
        if (cl.kind === 'cancel') {
          const p = R.current.claudeCode; R.current.claudeCode = null;
          if (!p) return say('No Claude sign-in is waiting for a code in this window.', 'dim');
          await api.claudeLoginCancel?.(p.id);
          return say('Stopped the Claude sign-in. Nothing changed.', 'dim');
        }
        if (cl.kind === 'logout') {
          R.current.claudeLogoutAsk = { at: Date.now() };
          return ask('Sign this server out of Claude?', { reason: 'Chat on the Claude subscription stops for everyone on this server until someone signs in again', action: 'sign the server out of Claude' });
        }
        const started = await api.claudeLoginStart();
        if (!started?.ok) return say(claudeRefusal(started, { cmd: CLAUDE_LOGIN_SLASH, start: true }), 'warn');
        const paste = 'Then paste the code it shows as your next line here: it goes to your server once, never to chat or history. /claude cancel stops.';
        if (started.pending && api.claudeLoginPoll) { // COLLECTOR-RES-P7: the server is busy (202); follow it to its link
          const rec = { id: started.login_id, at: Date.now(), pending: true }; // pending: the next line is NOT the code yet
          R.current.claudeCode = rec;
          say(CLAUDE_PENDING_LINE, 'dim');
          (async () => {
            const f = await claudeFollowPending(api, started, { intervalMs: claudePollMs, maxMs: claudePollMaxMs, cmd: CLAUDE_LOGIN_SLASH, stop: () => R.current.claudeCode !== rec || R.current.closed || SC.current.unmounted });
            if (f.stopped || R.current.claudeCode !== rec) return;
            if (f.ok) { R.current.claudeCode = { id: f.login_id, at: Date.now() }; return sayAll(claudeStartLines(f, { paste })); }
            if (f.exhausted) return say(CLAUDE_STILL_STARTING_LINE, 'warn'); // the record stays, so /claude cancel stops it
            R.current.claudeCode = null;
            return say(f.line, 'warn');
          })();
          return undefined;
        }
        R.current.claudeCode = { id: started.login_id, at: Date.now() };
        return sayAll(claudeStartLines(started, { paste }));
      }
      case '/dashboard': {
        if (!api.dashboardLink) return say('/dashboard is not available in this mode.', 'warn');
        const r = await api.dashboardLink(arg || '').catch(e => ({ kind: 'error', error: e?.message || 'failed' }));
        // The link is a credential: the lines go to the screen only; the dev transcript records that one was minted.
        for (const l of dashboardLines(r, { hyperlinks: supportsHyperlinks(env, Boolean(stdout?.isTTY)) })) {
          const sensitive = r.kind === 'link' && l.text.includes(r.url);
          dispatch({ type: 'note', text: l.text, tone: l.tone, ...(sensitive ? { redact: 'dashboard link minted' } : {}) });
        }
        return undefined;
      }
      case '/config': case '/settings':
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        return openConfig();
      case '/consent': {
        if (!api.consentStatus) return say('/consent is not available in this mode.', 'warn');
        const pending = R.current.consent || null;
        if (arg === 'grant') {
          if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
          const prov = String(restArg.replace(/^\S+\s*/, '') || pending?.provider || '').toLowerCase();
          if (!prov) return say('Which provider? /consent grant openai', 'warn');
          try { await api.grantConsent(prov); } catch (e) { return say(`Could not record your consent (${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}). Settings > Privacy in the dashboard does the same.`, 'warn'); }
          say(`✔ Consent recorded: ${prov} may receive your messages and tool results. Change it any time in Settings > Privacy.`, 'ok');
          R.current.consent = null;
          if (pending?.text) { say('Sending your message again.', 'dim'); return runTurn(pending.text); }
          return undefined;
        }
        let rec = null;
        try { rec = await api.consentStatus(); } catch (e) { return say(`Could not read your consent (${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}).`, 'warn'); }
        for (const [t, tone] of consentStatusLines(rec, { provider: pending?.provider })) say(t, tone);
        return undefined;
      }
      case '/compact': {
        const cpa = parseCompactArg(restArg);
        if (cpa.kind === 'usage') return say(COMPACT_USAGE, 'warn');
        if (cpa.kind === 'slot') return compactSlot(cpa.slot);
        if (subOf('compact', arg) === 'show') {
          const last = R.current.lastCompact;
          if (!last) return say('Nothing compacted in this session yet. /compact runs it.', 'warn');
          return help(compactShowLines(last));
        }
        if (!api.compactConversation) return say('/compact is not available in this mode.', 'warn');
        const id = S.current.ctx.conversationId;
        if (!id) return say('Nothing to compact yet: this conversation starts with your next message.', 'warn');
        if (S.current.turn) return say('A turn is still running in this conversation. Compact after it finishes.', 'warn');
        say('Compacting on the server (one model call)…', 'dim');
        let r;
        try { r = await api.compactConversation(id); } catch (e) { return say(compactError(e), 'warn'); }
        const v = compactResult(r);
        R.current.lastCompact = v;
        return help([
          { kind: 'plain', text: v.head },
          ...v.summaryLines.map(t => ({ kind: 'dim', text: `│ ${t}` })),
          ...(v.more ? [{ kind: 'dim', text: `│ … ${v.more} more line${v.more === 1 ? '' : 's'}. /compact show for all` }] : []),
          ...v.notes.map(t => ({ kind: 'dim', text: t }))
        ]);
      }
      case '/resume':
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        return resumeCmd(restArg);
      case '/dragon': { // the living dragon (qmotion DragonLive): /dragon, classic and hero = the one dragon show, fire = its last act; explain / ask / sleep are dragonModes.js
        const m = parseDragonArg(restArg);
        if (!m) return say(DRAGON_USAGE);
        if (m.mode === 'explain') return dragonExplain();
        if (m.mode === 'ask') return dragonAsk(m.question);
        if (m.mode === 'companion') {
          const r = companionCommand(m.arg, { settings: api.settings?.() || {}, plan: DC.current.plan(), artProblem: DC.current.artProblem() });
          if (r.save != null) { api.saveSetting?.('dragonCompanion', r.save); DC.current.refresh(); }
          say(r.text, r.tone);
          if (r.invoke && await DC.current.invoke()) bump(n => n + 1); // asking about the companion is also calling it
          return true;
        }
        if (m.mode === 'sleep') return dragonSleep();
        if (m.mode === 'fly') return dragonFly();
        if (m.mode === 'pick') { // plain /dragon: the ATTACHED agent's own dragon when it has one, else the classic Quox dragon
          const shown = await DC.current.invoke();
          if (shown) { bump(n => n + 1); return true; }
          const who = SN.current.agent;
          if (who && !dragonForAgent(who)) say(`${who[0].toUpperCase()}${who.slice(1)} has no dragon of its own; here's Quox.`, 'dim');
        }
        const room = clipRoom(m.mode === 'idle' ? 'classic' : m.mode, termRows(stdout), chromeH.current ?? 10); if (!room.ok) return say(room.note, 'warn');
        playDragon(m.mode, undefined); bump(n => n + 1); return true;
      }
      case '/dragon-fly': return arg ? say('Usage: /dragon-fly', 'warn') : dragonFly();
      case '/sound': return SND.current.command(arg, say);
      case '/tip': return showTip();
      case '/runs': return runsCommand(restArg); // QUOXON RUN-REQUEST: background runs (list, output, kill)
      case '/run': return openRunRequest(restArg); // quox#2102: open waiting run request N as its card
      case '/whatsnew': {
        const wn = subOf('whatsnew', arg); // the words: slash/subcommands.js (the /whatsnew menu)
        const tg = wn === 'on' || wn === 'off' ? wn : null;
        if (tg) { api.saveSetting?.('whatsNewStartup', tg); return say(tg === 'on' ? "What's new will show at startup when there is something new." : "What's new is off at startup. /whatsnew still works any time; /whatsnew on turns it back on.", 'ok'); }
        const all = wn === 'all';
        const st = api.settings?.() || {};
        const cs = unseenCommands({ registry: visibleRegistry(), seen: st.whatsNewSeen, all });
        if (cs.length) { say(`${all ? 'All commands' : 'New commands'} (${cs.length}):`); cs.forEach(e => say(`${e.usage ? e.usage.split(/\s+[\[<|]/)[0] : '/' + e.id}: ${e.desc}`)); }
        else say('No new commands since you last looked.');
        api.saveSetting?.('whatsNewSeen', seenAfter(REGISTRY));
        // QUOXON-WHATSNEW3: only entries newer than the last one shown (all: every entry), then mark them seen.
        const unseen = all ? listWhatsNew('all', whatsNewEntries).entries : unseenEntries(st.whatsNew, whatsNewEntries);
        const shown = all ? unseen : unseen.slice(0, LIST_DEFAULT);
        const entry = (e) => { say(`${e.title}: ${e.text}`); if (tryText(e)) say(`Try: ${tryText(e)}`); };
        say("What's new in Quox:");
        if (shown.length) { say(all ? `Every entry (${unseen.length}):` : `New since you last looked (${unseen.length}):`); shown.forEach(entry); if (unseen.length > shown.length) say(`${unseen.length - shown.length} more: /whatsnew all`); }
        else { const top = listWhatsNew('', whatsNewEntries).entries[0]; say('Nothing new since you last looked.'); if (top) say(`Latest: ${top.title}${tryText(top) ? ` (try ${tryText(top)})` : ''}. /whatsnew all lists every entry.`); }
        if (shown.length || !st.whatsNew?.id) api.saveSetting?.('whatsNew', seenRecord(version, whatsNewEntries)); return true; }
      case '/tips': { let plugins = []; try { plugins = (await api.installedPlugins?.()) || []; } catch { /* unreadable: plugin tips hidden */ }
        const r = tipsReply(arg, { mode: TP.current.mode, plugins });
        if (r.tips) { say(r.head); r.tips.forEach(t => dispatch({ type: 'tip', text: t.text, cmd: t.cmd })); r.tail.forEach(l => say(l)); return true; }
        r.lines.forEach((l, i) => say(l, i ? undefined : r.tone === 'plain' ? undefined : r.tone)); return true; }
      case '/tip-settings': {
        const r = tipSettingsReply(arg, TP.current.mode);
        if (r.mode) { TP.current.mode = r.mode; api.saveSetting?.('tips', r.mode); }
        return say(r.text, r.tone === 'plain' ? undefined : r.tone);
      }
      case '/welcome': { // replay the first screen: the Q art with the greeting text beside it, and (a real terminal, 40+ rows) the dragon greeting. No setup side effects: nothing is saved, no state is reset.
        dispatch({ type: 'introShow', text: introItem.text, cols: introItem.cols });
        if (motionOn && !mono() && (termRows(stdout) ?? 0) >= 40) { playDragon('greeting'); bump(n => n + 1); }
        return true; }
      case '/about': return dispatch({ type: 'welcome', version: packageVersion() });
      case '/help': return dispatch({ type: 'help', model: helpModel(arg, R.current.caps) });
      case '/clear': case '/new': case '/reset': {
        if (S.current.turn || R.current.waitingServer) stopTurnNow(); // cancel it exactly as Esc does, so busy and the divider reset
        const prev = S.current.ctx.conversationId;
        dispatch({ type: 'ctx', ctx: { conversationId: null } });
        SN.current.name = null; SN.current.saved = null;
        dispatch({ type: 'history.reset' });
        if (stdout?.isTTY) stdout.write('\x1b[2J\x1b[3J\x1b[H');
        setEpoch(e => e + 1);
        return say(prev ? 'Previous conversation saved. /resume to go back.' : 'New conversation.');
      }
      case '/stop': case '/cancel': { // same as Esc
        if (!S.current.turn && !R.current.waitingServer) return say('Nothing is running.', 'dim');
        stopTurnNow();
        return say('Stopped.', 'ok');
      }
      case '/aocl': return dispatch({ type: 'aocl.table' });
      case '/verbose':
        if (!subOf('verbose', arg)) return say(`verbose is ${S.current.verbose}. Use /verbose off|on|full`); // the words: slash/subcommands.js
        dispatch({ type: 'verbose', mode: subOf('verbose', arg) });
        if (api.saveSetting) api.saveSetting('verbose', subOf('verbose', arg)); // persisted per user (profile settings)
        return say(`verbose ${arg}${api.saveSetting ? ' (saved)' : ''}`);
      case '/rules': {
        if (arg === 'off' || arg === 'on') {
          R.current.rulesOn = arg === 'on';
          bump(n => n + 1);
          return say(arg === 'on' ? (rules?.files?.length ? 'Rules on.' : 'No QUOX.md loaded, nothing to turn on.') : 'Rules off for this session (nothing from QUOX.md is sent).');
        }
        const lines = rulesLines(rules, { enabled: R.current.rulesOn !== false, cols });
        const per = 20, pages = Math.max(1, Math.ceil(lines.length / per));
        const pg = Math.min(pages, Math.max(1, Number(arg) || 1));
        lines.slice((pg - 1) * per, pg * per).forEach(l => say(whole(l)));
        if (pages > 1) say(`page ${pg}/${pages}${pg < pages ? ` · /rules ${pg + 1} for more` : ''}`);
        return undefined;
      }
      case '/hat': { // quox#1183: change hats with no model turn. A normal hat switches now; a privileged one asks y/N.
        if (!api.hats || !api.bindHat) return say('Hat switching is not available in this mode.', 'warn');
        const R0 = R.current; const q = restArg.trim().replace(/^switch\b\s*/i, ''); // "/hat switch" is "/hat": the chooser
        const hatSub = subOf('hat', q.split(/\s+/)[0]), oneWord = !/\s/.test(q); // the words: slash/subcommands.js (the /hat menu)
        if (hatSub === 'new' || hatSub === 'edit' || hatSub === 'delete') { // CUSTOM-HATS (owner 2026-10-17): own hats, walked one card at a time
          if (!api.createHat || !api.updateHat || !api.deleteHat) return say('Custom hats are not available in this mode.', 'warn');
          if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
          return HW.current.start(hatSub, q.slice(hatSub.length).trim());
        }
        if (hatSub === 'yes' && oneWord) {
          const t = R0.hatPending; R0.hatPending = null;
          if (!t) return say('Nothing to confirm. /hat <name> first.', 'warn');
          if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
          let conv = S.current.ctx.conversationId;
          if (!conv) { conv = mintConversationId(randomUUID()); dispatch({ type: 'ctx', ctx: { conversationId: conv } }); }
          try { await api.bindHat(conv, t.id); } catch (e) { return say(`Hat not switched: ${e?.message || 'the server refused'}.`, 'warn'); }
          return say(`Hat switched: ${t.from || 'current'} → ${t.name}. Your next message runs on it.`, 'ok');
        }
        let hats, active = null;
        try { hats = await api.hats(); } catch (e) { return say(`Couldn't list hats: ${listFailure(e, profile)}`, 'warn'); }
        try { active = api.activeHat ? await api.activeHat(S.current.ctx.conversationId || null) : null; } catch { active = null; }
        if (!q || (hatSub === 'list' && oneWord)) {
          if (!hats.length) return say('No hats on this server.', 'warn');
          const hw = Math.min(26, Math.max(4, ...hats.map(x => [...String(x.name || x.key)].length)));
          const hrows = hats.map(x => ({ key: `${x.key === active?.key ? '* ' : '  '}${String(x.name || x.key).padEnd(hw)}`, text: `${x.description || x.definition?.description || x.key}${hatIsPrivileged(x) ? '  (privileged: asks you first)' : ''}` }));
          PK.current.open({ title: 'Change hat for this conversation', rows: hrows, sel: Math.max(0, hats.findIndex(x => x.key === active?.key)), hint: '↑↓ select · Enter put it on · Esc cancel', onPick: (_, i) => command(`/hat ${hats[i].key}`) });
          return undefined;
        }
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        const m = matchHat(q, hats);
        if (m.ambiguous) return say(`"${q}" matches more than one hat: ${hatChoices(m.ambiguous)}. Be more specific.`, 'warn');
        if (!m.hat) return say(`No hat matches "${q}". Hats you can pick: ${hatChoices(hats) || 'none'}.`, 'warn');
        if (active?.key === m.hat.key) return say(`Already wearing the ${m.hat.name || m.hat.key} hat.`);
        R0.hatPending = { id: m.hat.id, key: m.hat.key, name: m.hat.name || m.hat.key, from: active?.name || null, at: Date.now() };
        if (!hatIsPrivileged(m.hat)) return command('/hat yes'); // the person typed it: that is the authorization
        return ask(`Put on the ${R0.hatPending.name} hat?`, { action: `/hat ${m.hat.key}`, reason: 'It is a privileged hat: its tools can change real systems.' });
      }
      case '/org': {
        if (!api.orgs) return say('Org switching is not available in this mode.', 'warn');
        const R0 = R.current, curId = R0.orgId ?? api.orgId?.() ?? null;
        // Already authorised: the person typed this /org line themselves, or said y to an agent's suggested one (owner 2026-10-15,
        // 2026-11-06: a typed command is the authorisation, never double-approve). Read once and cleared, so it never carries over.
        const authorised = R0.preConfirmed === 'org' || R0.typedOrg === line.trim(); R0.preConfirmed = null; R0.typedOrg = null;
        const sub0 = (restArg.match(/^(\S+)\s*(.*)$/) || [])[1] || '';
        const sub = subOf('org', sub0) ?? sub0; // the words: slash/subcommands.js (the /org menu); '-' is back
        const query = (restArg.match(/^\S+\s+(.*)$/) || [])[1]?.trim() || '';
        let list;
        try { list = await api.orgs(); } catch (e) { return say(`Couldn't list your orgs: ${listFailure(e, profile)}`, 'warn'); }
        const openOrgPicker = (rowsIn, title, { confirm = false } = {}) => { // confirm: the explicit `/org switch` chooser keeps its y/N
          const orows = orgRows(rowsIn);
          const ow = Math.min(30, Math.max(4, ...orows.map(x => [...x.name].length)));
          PK.current.open({ title, rows: orows.map(x => ({ key: `${x.id === curId ? '* ' : '  '}${x.name.padEnd(ow)}`, text: `${x.slug || x.id}${x.role ? `  (${x.role})` : ''}` })), sel: Math.max(0, orows.findIndex(x => x.id === curId)),
            hint: confirm ? '↑↓ select · Enter switch (you confirm first) · Esc cancel' : 'Enter: switch this window only · d: also make it the default · ↑↓ select · Esc cancel',
            onChar: confirm ? undefined : (ch, i) => { if (ch !== 'd' && ch !== 'D') return false; switchOrgNow(orows[i], { quick: true, makeDefault: true }); PK.current.close(); return true; },
            onPick: (_, i) => (confirm ? (orows[i].id === curId ? say(`Already in ${orows[i].name}.`) : command(`/org switch ${orows[i].slug || orows[i].id}`)) : switchOrgNow(orows[i], { quick: true })) });
        };
        if (!sub || sub === 'list' || (sub === 'switch' && !query)) { // a bare /org switch offers the chooser, never a Usage line
          if (!list.length) return say('No orgs returned for this login.', 'warn');
          openOrgPicker(list, 'Move this session to an org', { confirm: sub === 'switch' });
          return undefined;
        }
        if (!['yes', 'back', 'switch'].includes(sub)) { // /org <name or slug fragment>: a unique match switches this window, else the picker opens filtered
          const q = restArg.trim();
          const m = matchOrg(q, list);
          if (m.org) return switchOrgNow(m.org, { quick: true });
          const part = orgCandidates(q, list); // verb stripped, best-matching token: never a dead end on a typo
          if (!part.length) return say(`No org of yours matches "${q}". /org lists them.`, 'warn');
          openOrgPicker(part, `Orgs matching "${q}"`);
          return undefined;
        }
        if (sub === 'yes') {
          const t = R0.orgPending; R0.orgPending = null;
          if (!t) return say('Nothing to confirm. /org switch <name> first.', 'warn');
          if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
          if (!api.switchOrg) return say('Org switching is not available in this mode.', 'warn');
          return switchOrgNow(t);
        }
        if (sub === 'back') { // owner 2026-10-15 "switch back": no "type /org switch <the org you were in>"
          const p = R0.prevOrg;
          if (!p) return say('No previous org in this session yet. /org lists yours.', 'warn');
          if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
          R0.orgPending = { id: p.id, name: p.name, at: Date.now() };
          if (authorised) return command('/org yes');
          return ask(`Switch back to ${p.name}?`, { action: `/org switch ${p.id} (${p.name})`, reason: 'This starts a new conversation in that org.' });
        }
        if (sub !== 'switch') return say('Usage: /org, /org switch <name or id>, or /org back', 'warn');
        if (!query) return say('Usage: /org switch <name or id>. /org lists them.', 'warn');
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        const m = matchOrg(query, list);
        if (m.ambiguous) return say(`"${query}" matches more than one: ${m.ambiguous.map(o => o.name).join(', ')}. Be more specific.`, 'warn');
        if (!m.org) return say(`No org of yours matches "${query}". /org lists them.`, 'warn');
        if (m.org.id === curId) return say(`Already in ${m.org.name}.`);
        R0.orgPending = { id: m.org.id, name: m.org.name, at: Date.now() };
        if (authorised) return command('/org yes'); // typed, or a y to the suggestion: one confirmation at most, never two
        return ask(`Switch to ${m.org.name}?`, { action: `/org switch ${m.org.id} (${m.org.name})`, reason: 'This starts a new conversation in that org.' });
      }
      case '/todo': case '/todos': {
        if (!api.todoAdd || !api.todoList) return say('This server has no Action Tracker.', 'warn');
        const t = parseTodo(cmd, restArg);
        try {
          if (t.kind === 'usage') return say(t.text, 'warn');
          if (t.kind === 'add') return say(todoAddedLine(await api.todoAdd(t.text)), 'ok');
          if (t.kind === 'move') {
            if (!api.todoMove) return say('This server cannot move Action Tracker items.', 'warn');
            const board = await api.todoList();
            const many = (t.refs || [t.ref]).length > 1;
            for (const ref of (t.refs || [t.ref])) {
              const r = resolveRef(ref, TODO_MAP.current, board);
              if (r.error) { say(r.error, 'warn'); continue; }
              if (r.note) say(r.note);
              const moved = await api.todoMove(r.id, t.to);
              say(`${todoMovedLine({ ...moved, title: moved.title || r.title })}${many ? '' : ' /todos shows the new numbers.'}`, 'ok');
            }
            return undefined;
          }
          const board = await api.todoList();
          const numbered = numberBoard(board);
          TODO_MAP.current = numbered.map;
          return say(todoBoardText(board, numbered));
        } catch (e) { return say(`Action Tracker: ${e?.message || 'failed'}`, 'warn'); }
      }
      case '/done': {
        if (!api.todoList || !api.todoMove) return say('This server cannot move Action Tracker items.', 'warn');
        const d = parseDone(restArg);
        if (d.kind === 'usage') return say(d.text, 'warn');
        try {
          const board = await api.todoList();
          for (const ref of d.refs) {
            const r = resolveRef(ref, TODO_MAP.current, board);
            if (r.error) { say(r.error, 'warn'); continue; }
            if (r.note) say(r.note);
            const moved = await api.todoMove(r.id, 'done');
            say(todoDoneLine(moved.title || r.title), 'ok');
          }
          return undefined;
        } catch (e) { return say(`Action Tracker: ${e?.message || 'failed'}`, 'warn'); }
      }
      case '/callmeforapprovals': case '/callme': {
        if (!api.callMe) return say('This server has no call-me setting.', 'warn');
        try {
          const { data, changed } = await api.callMe(parseCallMeSlashArgs(restArg));
          const lines = callMeStatusLines(data);
          return say(`${changed ? 'Updated. ' : ''}${lines.join('\n')}`);
        } catch (e) { return say(`Call me for approvals: ${e?.headline || e?.message || 'failed'}`, 'warn'); }
      }
      case '/plugin': case '/extensions': case '/extension': case '/addons': case '/apps': case '/plugins': {
        if (!api.pluginList) return say('This server has no plugin list.', 'warn');
        const want = /^(list|ls|all)?$/i.test(restArg.trim()) ? '' : restArg.trim().split(/\s+/)[0]; // "/extension list" is just the list
        try {
          if (want) {
            const one = (api.pluginGet ? await api.pluginGet(want) : null) || (await api.pluginList()).find(r => r.plugin_id === want || r.id === want);
            if (!one) return say(`No installed plugin named "${want}". /plugins lists them.`, 'warn');
            const on = one.is_enabled !== false && one.is_enabled !== 0;
            return say([`${one.plugin_id || want}  ${on ? 'enabled' : 'disabled'}  v${one.version || '?'}`, ...(one.installed_by ? [`installed by ${one.installed_by}${one.installed_at ? ` on ${String(one.installed_at).slice(0, 10)}` : ''}`] : []), ...(one.upgraded_at ? [`upgraded ${String(one.upgraded_at).slice(0, 10)}`] : [])].join('\n'));
          }
          const list = await api.pluginList();
          if (!list.length) return say('No plugins installed for this org.');
          const w = Math.max(...list.map(r => String(r.plugin_id || '').length));
          return say([`${list.length} plugin${list.length === 1 ? '' : 's'} (extensions). /plugins <name> for detail:`, ...list.map(r => `  ${String(r.plugin_id || '?').padEnd(w)}  ${r.is_enabled === false || r.is_enabled === 0 ? 'disabled' : 'enabled '}  v${r.version || '?'}`)].join('\n'));
        } catch (e) { return say(`Couldn't list plugins: ${e?.message || 'failed'}`, 'warn'); }
      }
      case '/budget': case '/budgets': {
        if (!api.budgetList) return say('This server has no budgets.', 'warn');
        const want = /^(list|ls|all)?$/i.test(restArg.trim()) ? '' : restArg.trim().split(/\s+/)[0];
        try {
          if (want) {
            const one = (api.budgetGet ? await api.budgetGet(want) : null) || (await api.budgetList()).find(b => b.id === want);
            if (!one) return say(`No budget ${want} in this org. /budget lists them.`, 'warn');
            return say(budgetDetailText(one));
          }
          return say(budgetListText(await api.budgetList()));
        } catch (e) { return say(`Couldn't read budgets: ${e?.message || 'failed'}`, 'warn'); }
      }
      case '/skills': {
        if (!api.skills) return say('This server has no skills list.', 'warn');
        try {
          const all = await api.skills();
          if (arg) {
            const sk = findSkill(all, arg);
            if (!sk) return say(`No skill named "${arg}". /skills lists them.`, 'warn');
            const full = (api.skill && sk.id ? await api.skill(sk.id) : null) || sk;
            skillDetail(full).forEach(l => say(whole(l)));
            return undefined;
          }
          if (!all.length) return say('No skills in this org yet.');
          say(`${all.length} skill${all.length === 1 ? '' : 's'}. /skills <name> for detail, /skill <name> [args] to run:`);
          skillRows(all.slice(0, 25), cols - 4).forEach(l => say(l));
          if (all.length > 25) say(`... and ${all.length - 25} more. /skills <name> shows any one.`);
        } catch (e) { dispatch({ type: 'error', text: `skills: ${e.message}` }); }
        return undefined;
      }
      case '/skill': {
        const argRest = line.trim().split(/\s+/).slice(2).join(' ');
        if (!arg) return say('Usage: /skill <name> [args]. /skills lists them.', 'warn');
        if (S.current.turn) return say('Wait for the current turn or press Esc first.', 'warn');
        if (blocked) return say(blocked, 'warn');
        if (api.skills) {
          try {
            const sk = findSkill(await api.skills(), arg);
            if (!sk) return say(`No skill named "${arg}". /skills lists them.`, 'warn');
            return submit(skillPrompt(sk.name || arg, argRest));
          } catch (e) { return dispatch({ type: 'error', text: `skills: ${e.message}` }); }
        }
        return submit(skillPrompt(arg, argRest));
      }
      case '/loop': { // QLOOP-LIVE: list | watch <id> | peek <id> | focus
        const [lw0, ...restW] = String(restArg || '').trim().split(/\s+/).filter(Boolean);
        const sub0 = lw0 && (subOf('loop', lw0) ?? lw0); // the words: slash/subcommands.js
        const lid = restW[0];
        if (!sub0 || sub0 === 'list') {
          const rows = (R.current.roster.allRows || []).filter(r => r.kind === 'loop');
          if (!rows.length) return say('No loops running or recent. Ask Quox to run something until it is done, and say yes to the loop offer.');
          for (const r of rows) say(`∞ ${r.id} │ ${r.name} │ ${r.state}${r.activity ? `, ${r.activity}` : ''}${LC.current.get(r.id) ? ' (card on screen)' : ''}`, r.state === 'failed' ? 'error' : undefined);
          return say('/loop watch <id> puts a live card in this chat. /loop peek <id> prints one snapshot.');
        }
        if (sub0 === 'focus') { const c = LC.current.focus(lid || null); return c ? say(`Keys on the loop card: Enter expands the output, s halts (y confirms), Esc leaves.`) : say('No loop card on screen. /loop watch <id> starts one.', 'warn'); }
        if (sub0 === 'watch') {
          if (!lid) return say('Usage: /loop watch <id>', 'warn');
          if (!api.loopEvents) return say('/loop watch is not available in this mode.', 'warn');
          const known = (R.current.roster.allRows || []).find(r => r.id === lid);
          const had = LC.current.get(lid);
          LC.current.watch(lid, { title: known?.name || '' });
          LC.current.focus(lid);
          return had ? say('That loop already has a card above; it has focus. Enter expands, s halts, Esc leaves.') : undefined; // the card's own last line lists the keys
        }
        if (sub0 === 'peek') {
          if (!lid) return say('Usage: /loop peek <id>', 'warn');
          try {
            const snap = await api.loopSnapshot(lid);
            const st = applyLoopSnapshot(initLoop({ id: lid, title: snap?.title || '' }), snap);
            for (const rs of cardLines(st, { cols: Math.max(40, cols - 4) })) say(rs.map(x => x.t).join(''));
          } catch (e) { say(`loop ${lid}: ${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || 'failed'}`, 'warn'); }
          return undefined;
        }
        return say('Usage: /loop list | watch <id> | peek <id> | focus', 'warn');
      }
      case '/roster': {
        const ro = R.current.roster;
        if (subOf('roster', arg) === 'all') {
          ro.all = !ro.all; ro.on = true;
          ro.rows = selectRows(ro.allRows, { all: ro.all }); ro.sel = 0;
          return say(ro.all ? 'Roster shows everything, background work included. /roster all again to hide it.' : 'Roster shows only what needs you. Background work is hidden.');
        }
        ro.on = !ro.on; if (!ro.on) { ro.focus = false; ro.peek = false; ro.confirm = null; }
        say(`Roster ${ro.on ? 'on' : 'off'}.${ro.sources ? '' : ' Not loaded yet.'}`);
        for (const src of ro.sources || []) {
          say(`${src.state === 'connected' ? '✔' : src.state === 'error' ? '✖' : '·'} ${src.label}: ${src.state === 'connected' ? `${src.count} shown` : `${src.state}${src.note ? ` (${src.note})` : ''}`}`, src.state === 'error' ? 'warn' : undefined);
        }
        for (const src of ro.sources || []) {
          if (src.id === 'agents' && src.state === 'connected') for (const l of attachLines(src.items, Date.now())) say(l);
          if (src.id === 'boxsessions' && src.state === 'connected') for (const l of sessionLines(src.items, Date.now())) say(l, /x\d/.test(l) ? 'warn' : undefined);
        }
        if (ro.sources) say('Down on an empty composer focuses the roster. Enter peeks, s stops (y confirms), Esc returns.');
        return undefined;
      }
      case '/vm': {
        if (!api.vm) return say('/vm is not available in this mode.', 'warn');
        if (!restArg) return say('Usage: /vm <list|info|doctor|start|stop|reboot|shutdown|snapshot|pool|node> <target> [args]', 'warn');
        try {
          const r = await api.vm(restArg.split(/\s+/));
          for (const l of r.lines) say(l, r.tone || undefined);
        } catch (e) { dispatch({ type: 'error', text: `vm: ${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || 'failed'}` }); }
        return undefined;
      }
      case '/hyperion': {
        if (!api.hyperion) return say('/hyperion is not available in this mode.', 'warn');
        try {
          const r = await api.hyperion();
          for (const l of r.lines) say(l, r.tone || undefined);
        } catch (e) { dispatch({ type: 'error', text: `hyperion: ${e?.status ? `HTTP ${e.status} ` : ''}${e?.message || 'failed'}` }); }
        return undefined;
      }
      case '/sitrep': {
        if (!api.sitrep) return say('/sitrep is not available in this mode.', 'warn');
        const r = await api.sitrep();
        return dispatch({ type: 'object', obj: { type: 'sitrep', data: sitrepData(r.situation, r.approvals) } });
      }
      case '/afk': { // owner 2026-10-15: "/afk need a break, keep my requests organised for my return"
        if (afkMeansSleep(restArg)) { await sleepNow(); return command('/dragon sleep'); } // owner 2026-10-29: "/afk going to bed" is /sleep
        const at = Date.now(); AWAY.current.last = at; AWAY.current.afk = { at, note: restArg || '', dnd: true }; AWAY.current.col ||= newCollected();
        try { away?.write?.(profile, at); } catch { /* the in-memory mark still works for this window */ }
        say(`Away from ${new Date(at).toISOString().slice(11, 16)} UTC${restArg ? ` (${whole(restArg)})` : ''}. Approvals and messages keep collecting; when you're back, /back shows everything since, grouped.`, 'ok');
        const pr = await setPresence('away', restArg, { dnd: true });
        if (!pr.ok) presenceFail(pr);
        else if (!pr.local) say(`Sessions now see: ${pr.notice || 'you are away'}. Nothing is approved while you are away; /back or any message marks you present.`, 'dim');
        offerDndToo();
        return undefined;
      }
      case '/donotdisturb': case '/dnd': {
        const p = parseDndArgs(restArg);
        if (!p.ok) return say(p.error, 'warn');
        // owner 2026-10-29: a bare /dnd never turns DND off. The old toggle read /afk's away mark as "DND on" and reported "off" on the first press.
        if (p.op === 'toggle' && AWAY.current.afk?.explicit) return say('Do not disturb is already on. /dnd off turns it off, /back ends it.', 'dim');
        if (p.op === 'off') return AWAY.current.afk ? dndOff() : say('Do not disturb is off.', 'dim');
        return dndOn(p.until);
      }
      case '/morningreport': {
        // The report is about the most recent DND/away window (start to end, or now if still on), not the current on/off state.
        const live = AWAY.current.afk ? { since: AWAY.current.col?.since, col: AWAY.current.col } : null;
        const win = live || AWAY.current.lastWindow || (AWAY.current.col ? { since: AWAY.current.col.since, col: AWAY.current.col } : null);
        const held = (c) => Boolean(c && ((c.inbox?.length || 0) + (c.slots?.length || 0)));
        if (!win || (!AWAY.current.afk && !held(win.col))) { // nothing held in the last window: same since-last-seen digest as /away, honest note first
          say(win ? 'Nothing was held in your last do not disturb window. Here is what happened since you were last here.' : 'Nothing was held: do not disturb was off. Here is what happened since you were last here.', 'dim');
          return sinceDigest();
        }
        const col = win.col;
        const approvals = Math.max(S.current.notify?.approvals || 0, [...S.current.approvals, ...S.current.waiting].length);
        const sessions = (R.current.roster.allRows || []).filter((x) => x.state === 'waiting').map((x) => String(x.name || x.key || 'a session')).slice(0, 8);
        const hm = (ms) => new Date(ms).toISOString().slice(11, 16);
        say(`🌙 Morning report${win.since ? ` since ${hm(win.since)} UTC` : ''}${win.until ? ` until ${hm(win.until)} UTC` : ''}`, 'ok');
        for (const [t, tone] of morningLines(col || newCollected(), { approvals, sessions })) say(t, tone);
        if (api.away && win.since) { try { dispatch({ type: 'object', obj: { type: 'away', data: await api.away(new Date(win.since).toISOString()) } }); } catch { /* the local digest above stands */ } }
        if (AWAY.current.afk) {
          AWAY.current.col = newCollected();
          R.current.dndAsk = { at: Date.now(), off: true }; say(askText('Good morning. Turn off do not disturb?', { action: 'end do not disturb and show approvals again (same as /dnd off)' }), 'ask');
        }
        return undefined;
      }
      case '/back': { // PRESENCE: present on the server too, then the digest (also ends do not disturb)
        // Presence is owner-level: if another window's first act already ended this away, the server's since/until win.
        let ended = null;
        if (AWAY.current.afk && api.getPresence) {
          try {
            const sp = await api.getPresence();
            const ea = sp?.ok && sp.presence && sp.presence.away !== true ? sp.presence.ended_away : null;
            if (ea && Date.parse(ea.until) >= AWAY.current.afk.at - 60000) ended = ea;
          } catch { /* unreadable: fall through to this window's own marks */ }
        }
        archiveWindow();
        AWAY.current.afk = null; AWAY.current.col = null;
        if (ended && api.away) {
          say(`✔ Welcome back, you were already marked present at ${new Date(ended.until).toISOString().slice(11, 16)} UTC (${ended.via || 'activity'} in another window).`, 'ok');
          try { dispatch({ type: 'object', obj: { type: 'away', data: { ...(await api.away(ended.since)), endedAt: ended.until } } }); }
          catch (e) { say(`away: could not read the digest (${e?.status ? `HTTP ${e.status}` : e?.message || 'failed'}). Nothing is assumed.`, 'warn'); }
          return undefined;
        }
        const pr = await setPresence('present', undefined, { human: true });
        if (!pr.ok) presenceFail(pr);
        return command('/away');
      }
      case '/observe': { // owner 2026-10-16: a note to the observer (the QUOXON session watching this window)
        if (!devObserverOn()) return say(DEV_OBSERVER_REFUSAL, 'warn');
        // quox#2222 follow-up (owner 2026-12-14): the target is a visible setting (observeSlot, shown in /settings), not a constant.
        const tm = /^to(?:\s+([\s\S]*))?$/i.exec(restArg.trim());
        if (tm) {
          const want = String(tm[1] || '').trim().toLowerCase();
          if (!want) return say(`/observe notes go to the ${observeSlot()} slot. Change it: /observe to <slot>`, 'dim');
          if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(want)) return say(`"${clip(want, 40)}" is not a slot name (letters, digits, - and _). Nothing was changed.`, 'warn');
          const ok = api.saveSetting ? api.saveSetting('observeSlot', want) : ((R.current.sessionSettings ||= {}).observeSlot = want, false);
          if (!api.saveSetting) (R.current.sessionSettings ||= {}).observeSlot = want;
          return say(`✔ /observe notes now go to the ${want} slot (${ok ? `saved to profile ${profile}` : 'this window only'}; shown in /settings).`, 'ok');
        }
        const slotTo = observeSlot();
        if (!restArg.trim()) return say(`Usage: /observe <text>  (posts into the ${slotTo} slot, for the session that watches your window; /observe to <slot> changes it)`, 'warn');
        if (!api.slotSay) return say('Slots are not available in this mode.', 'warn');
        const r = await api.slotSay(slotTo, maskForRelay(restArg.trim()), { from: myLabel(), fast: true, fromSlot: where.current.slot || null }); // VULCAN: slots may be relayed off the box
        if (!r.ok) return say(`observe: not delivered to ${slotTo} (${r.message})${r.status === 403 || r.status === 404 ? '. Fix: /observe to <slot> picks a slot this login can post to' : ''}`, 'warn');
        return say(`✔ noted for the observer (${slotTo}${r.viaOrgName ? ` in ${r.viaOrgName}` : ''})`, 'ok');
      }
      case '/poke': case '/wake': case '/nudge': case '/ping': case '/slap': case '/awaken': { // owner tried all five on 2026-10-15
        let known = restArg.trim().includes(' ') ? await slotNames(api) : null;
        if (known) { const L = localFacts(); known = [...known, ...L.sessions.map(x => x.name), ...L.sessions.flatMap(x => x.agents || [])]; } // AS-5: a live session or its agent is a target word too
        const m = parsePokeArgs(restArg, known); // FORCE-WAKE: --force is a no-op, never page text; TUI-WAKE-MULTI: a,b,c or a b c pages every one
        if (!m) return say(`Usage: ${cmd} <slot>[,<slot>...] [text]  (several slots: a,b,c or a b c; an urgent page; they are asked to acknowledge, and an idle session is woken to read it, even with an unsent draft, which is set aside and put back)`, 'warn');
        // AS-5: each name may be a session or agent (forge, VULCAN): its bound slot is paged. A name that cannot be resolved stops it all.
        const list = await slotRowsBounded();
        const each = await Promise.all(m.slot.split(',').map(t => messageTarget(t, { explicit: true, list })));
        const bad = each.filter(x => x.kind === 'refuse');
        if (bad.length) { for (const b of bad) say(b.message, 'warn'); return undefined; }
        const pageTo = [...new Set(each.map(x => String(x.slot).toLowerCase()))].join(',');
        return command(`/page ${pageTo} ${m.text ? m.text.trim() : `are you there? (${cmd.slice(1)} from ${myLabel() || 'the owner'})`}`);
      }
      case '/away': {
        if (!api.away) return say('/away is not available in this mode.', 'warn');
        const p = parseSince(restArg, { lastSeen: AWAY.current.last });
        if (!p.ok) return say(p.error, 'warn');
        try { dispatch({ type: 'object', obj: { type: 'away', data: await api.away(p.since) } }); }
        catch (e) { say(`away: could not read the digest (${e?.status ? `HTTP ${e.status}` : e?.message || 'failed'}). Nothing is assumed.`, 'warn'); }
        return undefined;
      }
      case '/mind': {
        if (!api.mind) return say('/mind is not available in this mode.', 'warn');
        if (MIND_HELP_ARGS.has(restArg.toLowerCase())) { for (const [text, tone] of mindHelpLines()) say(text, tone); return undefined; }
        try { for (const [text, tone] of mindLines(await api.mind(restArg || undefined))) say(text, tone); }
        catch (e) {
          const isCommand = (n) => REGISTRY.some(x => x.kind === 'command' && x.status === 'active' && x.id === n);
          for (const [text, tone] of mindErrorLines(e, restArg, { isCommand })) tone === 'error' ? dispatch({ type: 'error', text }) : say(text, tone);
        }
        return undefined;
      }
      case '/observer': case '/observers': case '/lucid': {
        if (!api.observers) return say('Observers are not available in this mode.', 'warn');
        try { for (const [text, tone] of observerLines(await api.observers(), cols)) say(text, tone); }
        catch (e) { dispatch({ type: 'error', text: `observers: ${e.message}` }); }
        return undefined;
      }
      case '/inbox': { // HITL-INBOX-BAR: the owner's Quox inbox, in the chat
        if (!api.inboxItems) return say('The inbox is not available in this mode.', 'warn');
        const q = parseInbox(restArg);
        if (q.kind === 'usage') return say(INBOX_USAGE, q.help ? 'dim' : 'warn'); // /inbox help is asked for, not a mistake
        let items; let total = null; let hasMore = null;
        try { if (api.inboxPage) ({ items, total, hasMore } = await api.inboxPage({ limit: 30, page: 1 })); else items = await api.inboxItems({ limit: 30 }); }
        catch (e) { return dispatch({ type: 'error', text: `Could not read the inbox (${e.message}). That does not mean it is empty; try again or run: quox inbox list` }); }
        const top = newestFirst(items); // INBOX-PAGING: #1..#30, absolute; later pages are asked of the collector, never pulled whole
        const topComplete = hasMore === false || (total != null && total <= top.length) || top.length < 30;
        if (topComplete && total == null) total = top.length;
        R.current.inboxList = top; R.current.inboxSeen = arrivals(items, R.current.inboxSeen || null).ids;
        const barText = () => inboxBarText(newestFirst(items).slice(0, INBOX_BAR_READ), cols, barOpts()); // TUI-CARD-SYNC: the poll's basis, never a 30-item count
        dispatch({ type: 'notify', patch: { inboxBar: barText() } });
        if (q.kind === 'mutes') { for (const l of mutesLines(inboxMutes())) say(l.text, l.tone); return undefined; }
        if (q.kind === 'mute' || q.kind === 'unmute') {
          const key = q.source.toLowerCase(); const next = { ...inboxMutes() };
          if (q.kind === 'mute') next[key] = Date.now() + q.ms; else if (!next[key]) return say(`${q.source} is not muted. ${mark('/inbox mutes')} lists them.`, 'warn'); else delete next[key];
          if (api.saveSetting) api.saveSetting('inboxMutes', next); else (R.current.sessionSettings ||= {}).inboxMutes = next;
          dispatch({ type: 'notify', patch: { inboxBar: barText() } });
          return say(q.kind === 'mute' ? `✔ muted ${q.source} for ${Math.round(q.ms / 360000) / 10}h: no arrival lines, out of the bar count, still listed in /inbox. Approvals are never muted. ${mark(`/inbox unmute ${q.source}`)} undoes it.` : `✔ unmuted ${q.source}`, 'ok');
        }
        // One page of 10 by absolute position: from the first read when it holds it, else GET ?limit=10&page=p.
        const pages = new Map();
        const pageAt = async (p) => {
          if (pages.has(p)) return pages.get(p);
          const s0 = (p - 1) * INBOX_PAGE;
          let out;
          if (s0 + INBOX_PAGE <= top.length || topComplete) out = { rows: top.slice(s0, s0 + INBOX_PAGE), total };
          else if (api.inboxPage) { const r = await api.inboxPage({ limit: INBOX_PAGE, page: p }); if (r.total != null) total = r.total; out = { rows: newestFirst(r.items), total: r.total ?? (r.hasMore === false ? s0 + r.items.length : null), hasMore: r.hasMore }; }
          else { const r = await api.inboxItems({ limit: INBOX_PAGE, page: p }); out = { rows: newestFirst(r), total: r.length < INBOX_PAGE ? s0 + r.length : null }; }
          pages.set(p, out); return out;
        };
        const pick = async (n) => {
          let it = null;
          try { it = n <= top.length ? top[n - 1] : topComplete ? null : (await pageAt(pageOfItem(n))).rows[(n - 1) % INBOX_PAGE]; }
          catch (e) { say(`Could not read item ${n} (${whole(e?.message || 'failed')}).`, 'warn'); return null; }
          if (!it) say(`No item ${n}: ${total != null ? `the inbox has ${total}` : 'the list is shorter'}. ${mark('/inbox')} shows the newest.`, 'warn');
          return it;
        };
        const unreadCut = !topComplete; // the unread count below only covers the first 30
        let view = q;
        if (q.kind === 'more') {
          const last = R.current.inboxView;
          if (last && !last.more) return say(`That was the last page. ${mark('/inbox')} shows the newest.`, 'dim');
          view = { kind: last?.mode === 'unread' ? 'unreadList' : 'list', page: (last?.page || 1) + 1 };
        }
        if (view.kind === 'list') {
          const p = view.page || 1;
          let pg; try { pg = await pageAt(p); } catch (e) { return dispatch({ type: 'error', text: `Could not read page ${p} of the inbox (${e.message}). Try again or run: quox inbox list --page ${p} --limit ${INBOX_PAGE}` }); }
          if (!pg.rows.length && p > 1) return say(pg.total != null ? `No page ${p}: the inbox has ${pg.total} items (${Math.max(1, Math.ceil(pg.total / INBOX_PAGE))} pages). ${mark('/inbox')} shows the newest.` : `Page ${p} is empty. ${mark('/inbox')} shows the newest.`, 'warn');
          const first = (p - 1) * INBOX_PAGE + 1; const last = first + pg.rows.length - 1;
          const more = pg.total != null ? last < pg.total : pg.hasMore ?? pg.rows.length === INBOX_PAGE;
          R.current.inboxView = { mode: 'all', page: p, more };
          const paging = pg.rows.length ? pagingLine({ first, last, total: pg.total, hasMore: more, page: p, cols }) : '';
          for (const l of inboxTable(items, Date.now(), cols, INBOX_PAGE, inboxMutes(), { rows: pg.rows, nums: pg.rows.map((_, i) => first + i), paging, unreadMore: unreadCut })) say(l.text, l.tone === 'accent' ? 'warn' : l.tone);
          return undefined;
        }
        if (view.kind === 'unreadList') { // every unread, by walking the collector's pages of 100 only as far as this page needs
          const p = view.page || 1; const want = p * INBOX_PAGE + 1;
          const found = []; let exhausted = false;
          try {
            if (api.inboxPage) {
              for (let pp = 1; pp <= 20 && found.length < want; pp++) {
                const r = await api.inboxPage({ limit: 100, page: pp });
                newestFirst(r.items).forEach((it, i) => { if (isUnread(it)) found.push({ it, n: (pp - 1) * 100 + i + 1 }); });
                if (r.hasMore === false || !r.items.length || (r.total != null && pp * 100 >= r.total)) { exhausted = true; break; }
              }
            } else {
              const every = newestFirst(api.inboxAllItems ? await api.inboxAllItems() : await api.inboxItems({ limit: 100 }));
              every.forEach((it, i) => { if (isUnread(it)) found.push({ it, n: i + 1 }); }); exhausted = true;
            }
          } catch (e) { return dispatch({ type: 'error', text: `Could not read the unread items (${e.message}). That does not mean there are none; try again or run: quox inbox list` }); }
          const s0 = (p - 1) * INBOX_PAGE; const pageRows = found.slice(s0, s0 + INBOX_PAGE);
          if (!pageRows.length) return say(p > 1 ? `No unread page ${p}: ${found.length} unread. ${mark('/inbox unread')} shows the first.` : `Nothing unread. ${mark('/inbox')} lists everything.`, p > 1 ? 'warn' : 'dim');
          const more = found.length > s0 + pageRows.length;
          R.current.inboxView = { mode: 'unread', page: p, more };
          const paging = pagingLine({ mode: 'unread', first: s0 + 1, last: s0 + pageRows.length, total: exhausted ? found.length : null, hasMore: more, page: p, cols });
          for (const l of inboxTable(items, Date.now(), cols, INBOX_PAGE, inboxMutes(), { rows: pageRows.map((x) => x.it), nums: pageRows.map((x) => x.n), paging, unreadMore: unreadCut })) say(l.text, l.tone === 'accent' ? 'warn' : l.tone);
          return undefined;
        }
        if (q.kind === 'read' || q.kind === 'unread') {
          const markRead = q.kind === 'read';
          let targets;
          if (q.all) { // "all" is ALL unread, paged through the API, not just the 10 listed
            let every; try { every = api.inboxAllItems ? await api.inboxAllItems() : await api.inboxItems({ limit: 100 }); } catch (e) { return dispatch({ type: 'error', text: `Could not read the whole inbox (${e.message}). Nothing was marked ${q.kind}.` }); }
            targets = markRead ? unreadItems(every) : readItems(every);
          } else { targets = []; for (const n of (q.ns || [q.n])) { const it = await pick(n); if (it) targets.push(it); } }
          if (!targets.length) return q.all ? say(markRead ? 'Nothing unread.' : 'Nothing read to mark unread.', 'dim') : undefined;
          let ok = 0; const bad = []; let next = 0;
          const worker = async () => { while (next < targets.length) { const it = targets[next++]; try { await api.inboxMarkRead(it.id, markRead); ok++; } catch (e) { bad.push(e?.message || 'failed'); } } };
          await Promise.all(Array.from({ length: Math.min(5, targets.length) }, worker));
          if (bad.length) say(`Marked ${ok} ${q.kind}; ${bad.length} failed (${whole(bad[0])}).`, 'warn'); else say(`✔ marked ${ok} ${q.kind}`, 'ok');
          refreshInboxBar({ force: true });
          return undefined;
        }
        const it = await pick(q.n); if (!it) return undefined;
        if (q.kind === 'open' && isApprovalItem(it)) {
          let flat = []; try { flat = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds: [] }).flatMap((g) => g.items.map((x) => x.item.id)); } catch { /* falls to /approvals below */ }
          const at = flat.indexOf(it.id);
          return command(at >= 0 ? `/approvals ${at + 1}` : '/approvals');
        }
        let full = it; try { full = (await api.inboxItem(it.id)) || it; } catch (e) { say(`Could not load the full item (${whole(e?.message || 'failed')}); showing the list row.`, 'warn'); }
        for (const l of inboxDetail(full, Date.now(), q.n)) say(l.text, l.tone === 'accent' ? 'ok' : l.tone === 'text' ? undefined : l.tone);
        refreshInboxBar({ force: true });
        return undefined;
      }
      case '/incident': case '/incidents': { // QUOXON incidents-tui: the same reads/writes as `quox monitoring incidents`
        if (!api.incidentsOpen) return say('Incidents are not available in this mode. In a terminal: quox monitoring incidents list --status open', 'warn');
        const q = parseIncident(restArg);
        if (q.kind === 'usage') return say(INCIDENT_USAGE, 'warn');
        const IW = Math.max(40, Math.min(72, cols - 4));
        const loadInc = async () => { const l = openIncidents(await api.incidentsOpen()); R.current.incidentList = l; return l; };
        const readFail = (e) => dispatch({ type: 'error', text: `Could not read incidents (${e.message}). That does not mean there are none; try again or run: quox monitoring incidents list --status open` });
        if (q.kind === 'list') {
          let l; try { l = await loadInc(); } catch (e) { return readFail(e); }
          for (const x of incidentTable(l, Date.now(), IW)) say(x.text, x.tone);
          return undefined;
        }
        let shown = R.current.incidentList;
        if (!shown) { try { shown = await loadInc(); } catch (e) { return readFail(e); } say(`(numbers from the list just read; ${mark('/incidents')} shows it)`, 'dim'); }
        const row = incidentByNumber(shown, q.n);
        if (!row) return say(`No incident ${q.n}: the last list had ${shown.length}. ${mark('/incidents')} shows it again.`, 'warn');
        const icmd = incidentCmd(q.n);
        const witLine = (d) => (d?.witnessed?.stored ? 'witnessed' : `NOT witnessed (${d?.witnessed?.reason || 'no envelope stored'})`);
        const keep = (d) => { if (d?.incident) R.current.incidentList[q.n - 1] = { ...row, ...d.incident }; }; // numbers stay put until the next list
        if (q.kind === 'show') {
          let full = row; try { full = (await api.incident(row.id)) || row; } catch (e) { say(`Could not load the full incident (${whole(e?.message || 'failed')}); showing the list row.`, 'warn'); }
          for (const x of incidentDetail(full, Date.now(), q.n, IW)) say(x.text, x.tone);
          return undefined;
        }
        if (q.kind === 'claim') {
          let d; try { d = await api.incidentTransition(row.id, { assigned_to: 'me' }); } catch (e) { return say(`Claim failed: ${e.message}. Nothing changed.`, 'warn'); }
          keep(d);
          say(`✔ Claimed incident ${q.n} (${row.id}), ${witLine(d)}.`, 'ok');
          return say(afterClaimLine(d.incident, { cmd: icmd }), 'dim');
        }
        if (q.kind === 'assign') {
          if (!q.agent) return say(`Usage: /incident ${q.n} assign <slot|agent>${row.suggested_agent ? ` (suggested: ${row.suggested_agent})` : ''}. slot:<name> or agent:<id> picks the kind.`, 'warn');
          let d; try { d = await api.incidentAssign(row.id, q.agent); } catch (e) { return say(`Assign failed: ${e.message} Nothing changed.`, 'warn'); }
          keep(d);
          const a = d.assignee || {};
          say(`✔ Assigned incident ${q.n} (${row.id}) to ${a.name || q.agent} (${a.kind || 'assignee'}), ${witLine(d)}.`, 'ok');
          for (const l of afterAssignLines(d, { cmd: icmd })) say(l.text, l.tone);
          return undefined;
        }
        if (q.kind === 'resolve' || q.kind === 'false-positive') {
          const status = q.kind === 'resolve' ? 'resolved' : 'false_positive';
          if (!q.text) return say(`${q.kind} needs your words: ${icmd(q.kind)}`, 'warn');
          if (q.text.length > 500) return say(`That is ${q.text.length} characters; the limit is 500. Nothing changed.`, 'warn');
          let d; try { d = await api.incidentTransition(row.id, { status, resolution: q.text }); } catch (e) { return say(`${q.kind} failed: ${e.message}. Nothing changed.`, 'warn'); }
          keep(d);
          return say(`✔ Incident ${q.n} (${row.id}) is ${status.replace('_', ' ')}, ${witLine(d)}. Nothing more to do.`, 'ok');
        }
        return say(INCIDENT_USAGE, 'warn');
      }
      case '/proposals': { // QINTEL (owner 2026-11-27): the people-first list, the same lines as `quox proposals list`
        // Every view is command output (bang.out), never note-painted: a note strips colour-code-shaped text, and a handle
        // such as mid0m7x would lose its "0m" and name another proposal.
        const out = (lines) => { R.current.spinStop?.(); dispatch({ type: 'bang.out', text: lines.join('\n') }); };
        const pq = parseProposalsArg(restArg);
        if (pq.kind === 'help') return out(fitLines(proposalsHelpLines(), cols - 2));
        if (pq.kind === 'report') { // QINTEL R5: generate a proposals-summary report (`quox reports generate --kind proposals-summary`)
          if (!api.proposalsReport) return say('Reports are not available in this mode.', 'warn');
          let rep;
          try { rep = await api.proposalsReport(); }
          catch (e) { return dispatch({ type: 'error', text: `Could not generate the proposals report (${e?.message || e}). Nothing is shown as empty; try again or run: quox reports generate --kind proposals-summary` }); }
          const { reportReaderLines } = await import('../commands/reports.js'); // lazy: not on the TUI's startup path
          // Command output (bang.out), never note-painted, like bare /proposals: stored text keeps its exact characters.
          return out(reportReaderLines(rep?.report || {}, { width: cols - 2 }));
        }
        const pick = (n) => pickShown(R.current.proposalsShown, n, { now: Date.now(), orgId: waitOrgId() });
        if (pq.kind === 'cli') { // /proposals decide 2 --approve: the number the list showed, as its full id (and rev/round)
          const pk = pick(pq.n); if (!pk.ok) return say(pk.line, 'warn');
          const rw = rewriteCliNumber(pq, pk.item); if (rw.error) return say(rw.error, 'warn');
          const hit = resolveCliSlash(cmd, rw.rest);
          if (hit) return cliSlashRun(hit);
          return say(`Unknown /proposals command "${whole(restArg.trim())}". /proposals help shows the commands.`, 'warn');
        }
        if (pq.kind === 'bad-action') return say(`Unknown action "${whole(pq.word)}" for proposal ${pq.n}. Use approve, reject, defer <time>, link or open (/proposals help).`, 'warn');
        if (pq.kind === 'act') {
          const pk = pick(pq.n); if (!pk.ok) return say(pk.line, 'warn');
          const until = pq.action === 'defer' ? (pq.rest.trim() || null) : undefined;
          const hit = actionHit(pk.item, pq.action, { until });
          if (hit.error) return say(hit.error, 'warn');
          return cliSlashRun(hit);
        }
        if (pq.kind === 'item') {
          const pk = pick(pq.n); if (!pk.ok) return say(pk.line, 'warn');
          const it = pk.item;
          const { readerItemLines, isDecidable, dayWords } = await import('../commands/proposals.js'); // lazy: not on the startup path
          let p = it.row; let note = null;
          if (api.proposalGet) { try { p = (await api.proposalGet(it.id)) || it.row; } catch (e) { note = `Could not load it in full (${whole(e?.message || 'failed')}); showing what the list read.`; } }
          const changed = p.current_revision !== it.rev || p.current_round !== it.round;
          const menu = itemMenu({ decidable: isDecidable(p), risk: p.risk, changed, now: Date.now(), dayWords });
          const lines = [...(note ? [note] : []), ...readerItemLines(p, { n: it.n, handle: it.handle, width: cols - 2 })];
          if (changed) lines.push('', `It changed since the list (it was revision ${it.rev} round ${it.round}), so it cannot be decided by number. List again: /proposals`);
          lines.push(...menuLines(it.n, menu));
          out(fitLines(lines, cols - 2));
          R.current.proposalsPickAsk = { kind: 'action', n: it.n, menu, at: Date.now() };
          return undefined;
        }
        if (pq.kind === 'new') { // QINTEL piece 2: five short questions, then quox proposals draft behind y/N
          let roadmaps = null; let note = null;
          if (api.planRoadmaps) { try { roadmaps = await api.planRoadmaps(); } catch (e) { note = `Could not read your roadmaps (${whole(e?.message || 'failed')}), so type the roadmap id when asked.`; } }
          const st = draftStart({ roadmaps, now: Date.now() });
          R.current.proposalsDraft = st;
          return out(fitLines([...(note ? [note] : []), ...draftPrompt(st)], cols - 2));
        }
        if (pq.kind === 'other') { // /proposals show <handle>, /proposals decide <handle> ...: that quox proposals command (a write asks y/N first)
          const hit = resolveCliSlash(cmd, restArg);
          if (hit) return cliSlashRun(hit);
          return say(`Unknown /proposals command "${whole(restArg.trim())}". /proposals lists them; /proposals help shows the commands.`, 'warn');
        }
        if (!api.proposalsList) return say('Proposals are not available in this mode.', 'warn');
        const orgAt = waitOrgId();
        let res;
        try { res = await api.proposalsList(); }
        catch (e) { return dispatch({ type: 'error', text: `Could not read your proposals (${e?.message || e}). That does not mean there are none; try again or run: quox proposals list` }); }
        const { readerListLines, readerListItems } = await import('../commands/proposals.js'); // lazy: not on the TUI's startup path
        const rows = res.rows || [];
        const items = readerListItems(rows);
        R.current.proposalsShown = { items, at: Date.now(), orgId: orgAt }; // numbers mean THIS list: full id, revision, round
        const lines = readerListLines(rows, { total: res.total, last: res.last, width: cols - 2 });
        if (items.length) lines.push('', ...fitLines([`Type a number to open it (1 to ${items.length}), or /proposals help.`], cols - 2));
        out(lines);
        R.current.proposalsPickAsk = items.length ? { kind: 'item', at: Date.now() } : null;
        return undefined;
      }
      case '/mail': { // TUI-MAIL: triaged InboxQ mail, read only (same reads as `quox mail list`)
        if (!api.mailMessages) return say('Mail is not available in this mode.', 'warn');
        const q = parseMail(restArg);
        if (q.kind === 'usage') return say(MAIL_USAGE, 'warn');
        let list;
        try { list = mailNewestFirst(await api.mailMessages({ limit: 30, zone: q.zone })).slice(0, 10); }
        catch (e) { return dispatch({ type: 'error', text: `Could not read your mail (${e.message}). That does not mean it is empty; try again or run: quox mail list` }); }
        if (!list.length && !q.zone) {
          let accts = null; try { accts = await api.mailAccounts(); } catch { /* unknown: fall through to the plain empty line */ }
          if (accts && !accts.length) { for (const l of noMailboxLines()) say(l.text, l.tone); return undefined; }
        }
        if (q.kind === 'list') { for (const l of mailTable(list, Date.now(), cols, 10)) say(l.text, l.tone === 'accent' ? 'warn' : l.tone); return undefined; }
        const m = list[q.n - 1]; if (!m) return say(`No message ${q.n}: the list has ${list.length}. ${mark('/mail')} shows it.`, 'warn');
        let full = m; try { full = (await api.mailMessage(m.id)) || m; } catch (e) { say(`Could not load the full message (${whole(e?.message || 'failed')}); showing the list row.`, 'warn'); }
        for (const l of mailDetail(full, Date.now(), q.n)) say(l.text, l.tone === 'accent' ? 'ok' : l.tone === 'text' ? undefined : l.tone);
        return undefined;
      }
      case '/signal': { // SIGNAL (SCOUT 2026-12-13): QuoxSignal, read only, the same reads as `quox signal`
        const last0 = S.current.history.at(-1); // anything printed after this point makes the reply late
        const late = () => signalReplyLate(last0, S.current.history);
        const out = (lines) => { R.current.spinStop?.(); dispatch({ type: 'bang.out', text: fitLines(signalLateLines(lines, line.trim(), late()), cols - 2).join('\n') }); };
        const fail = (e, what, verb) => dispatch({ type: 'error', text: signalLateLines([signalErrorLine(e, what, verb)], line.trim(), late()).join(' ') });
        if (!api.signalStats) return say('QuoxSignal is not available in this mode.', 'warn');
        const sq = parseSignal(restArg);
        if (sq.kind === 'usage') return say(SIGNAL_USAGE, 'warn');
        if (sq.kind === 'help') return out(signalHelpLines());
        if (sq.kind === 'overview') {
          let stats; let sources;
          try { [stats, sources] = await Promise.all([api.signalStats(), api.signalSources()]); }
          catch (e) { return fail(e, 'QuoxSignal', 'quox signal stats'); }
          return out(overviewLines(stats, sources, cols - 2));
        }
        if (sq.kind === 'ideas') {
          let ideas;
          try { ideas = await api.signalIdeas({ status: 'pending' }); }
          catch (e) { return fail(e, 'the QuoxSignal ideas', 'quox signal proposals list --status pending'); }
          return out(ideasLines(ideas, cols - 2));
        }
        if (sq.kind === 'items') {
          const orgAt = waitOrgId();
          let items;
          try { items = (await api.signalItems({ limit: SIGNAL_ITEMS_LIMIT, stage: sq.stage })).slice(0, SIGNAL_ITEMS_LIMIT); }
          catch (e) { return fail(e, 'the QuoxSignal items', `quox signal items list --limit ${SIGNAL_ITEMS_LIMIT}${sq.stage ? ` --stage ${sq.stage}` : ''}`); }
          R.current.signalShown = items.length ? { ids: items.map((x) => x.id), at: Date.now(), orgId: orgAt } : null; // numbers mean THIS list
          return out(itemsLines(items, { stage: sq.stage, cols: cols - 2 }));
        }
        // sq.kind === 'show': a number from the last /signal items list, in this org, for 15 minutes
        const shown = R.current.signalShown;
        if (!shown || shown.orgId !== waitOrgId() || Date.now() - shown.at > SIGNAL_LIST_MAX_AGE_MS) return say(`No recent items list to pick ${sq.n} from. ${mark('/signal items')} lists them first.`, 'warn');
        const id = shown.ids[sq.n - 1];
        if (!id) return say(`No item ${sq.n}: the list has ${shown.ids.length}. ${mark('/signal items')} shows it again.`, 'warn');
        let got;
        try { got = await api.signalItem(id); }
        catch (e) { return fail(e, `QuoxSignal item ${id}`, `quox signal items show ${id}`); }
        return out(itemDetailLines(got.item || { id }, got.lenses, sq.n));
      }
      case '/approvals': {
        if (/^help$/i.test(restArg.trim())) { // the syntax lives here, not above every list
          say(`${mark('/approve N')} ${mark('/deny N <reason>')} ${mark('/approvals N')} detail ${mark('/approvals walkthrough')} one at a time ${mark('/approvals mine|agents|old|<agent>')} filter ${mark('/approvals auto on|off')} open new ones by themselves (privileged: ${mark('/approve N confirm')})`);
          return undefined;
        }
        if (/^auto\b/i.test(restArg.trim())) { // APPROVALS-AUTO: the real verb behind "/approvals instant-interrupt"
          const a = parseApprovalsArg(restArg);
          if (a.kind !== 'auto') return say(`Unknown option "${restArg.trim()}" for /approvals. Use ${mark('/approvals auto on')} or ${mark('/approvals auto off')}.`, 'warn');
          const st = AO.current.st;
          if (a.set === null) return say(`New approvals open by themselves: ${st.enabled ? 'on' : 'off'}. ${mark(`/approvals auto ${st.enabled ? 'off' : 'on'}`)} changes it.`);
          st.enabled = a.set;
          const saved = api.saveSetting ? api.saveSetting('approvalsAuto', a.set) : false;
          return say(a.set ? `✔ New approvals and questions now open by themselves as a card (after your draft or turn, never mid-typing). Nothing is ever answered for you.${saved ? '' : ' (Not saved to this profile: this window only.)'}` : `✔ New approvals no longer open by themselves; the ⏸ line and ${mark('/approvals')} still show them.${saved ? '' : ' (Not saved to this profile: this window only.)'}`, 'ok');
        }
        let items;
        let stats = null; let statsErr = null;
        // the list and the org-wide count are independent reads: ask together (the first decision waited on both in turn)
        const statsP = api.approvalStats ? api.approvalStats().then((v) => { stats = v; }, (e) => { statsErr = e.message; }) : Promise.resolve();
        // approvals waiting in the user's OTHER orgs: a count and the switch command, never their contents
        let moreOrgs = []; let moreRes = null;
        const moreP = api.otherOrgApprovals ? api.otherOrgApprovals().then((v) => { moreRes = v; moreOrgs = crossOrgTuiLines(v); }, () => {}) : Promise.resolve();
        const orgAt = waitOrgId();
        try { items = await api.approvals(); }
        catch (e) { await statsP; return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}). That does not mean nothing is waiting; try again or run: quox inbox list` }); }
        await Promise.all([statsP, moreP]);
        const sayMoreOrgs = () => { for (const l of moreOrgs) say(l, 'warn'); };
        const cardIds = [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean);
        const groups = groupApprovals(items, { conversationId: S.current.ctx.conversationId, cardIds });
        const flat = groups.flatMap(g => g.items.map(x => x.item));
        dispatch({ type: 'inbox', items: flat });
        R.current.shownIds = flat.map(x => x.id);
        const forMe = setApprovalsRead(items, orgAt) || approvalsForMe(flat, { userId: api.userId?.() || null, selfIds: selfIds() }); // AS-24: the bar counts what you can answer, never this list's own basis
        const hidden = stats ? Math.max(0, stats.awaiting - flat.length) : 0;
        const fArg = restArg.trim();
        { const pk = parseApprovalsArg(fArg, { items: flat }); if (pk.kind === 'unknown') return say(`Unknown option "${fArg}" for /approvals. Options: ${APPROVALS_OPTIONS}.${/instant|interrupt|pop|auto/i.test(fArg) ? ` To have new ones open by themselves: ${mark('/approvals auto on')}.` : ''}`, 'warn'); }
        const runsLine = runsWaitingLine(); // QUOXON ONE-PROMPT: run requests are not approvals, but /approvals never looks empty beside one
        if (!flat.length && !hidden && !statsErr) {
          // quox#2037 (owner 2026-11-28): nothing here but cards you can answer in another org: open them here, one at a
          // time, each labelled with its org and answered in THAT org (walkCrossOrg). The window never switches.
          const there = (!fArg || /^walkthrough$/i.test(fArg)) && api.approvalsInOrg ? await otherOrgCards(moreRes) : [];
          if (there.length) {
            const names = [...new Set(there.map(x => x.__orgName))];
            say(`Nothing waiting in ${orgShown() || 'this org'}. ${there.length} waiting for you in ${names.join(' and ')}: answering ${there.length === 1 ? 'it' : 'them'} here, in ${names.length === 1 ? 'that org' : 'their own org'}, without switching.`, 'warn');
            if (runsLine) say(runsLine, 'warn');
            return walkStart(there.map(approvalAsWalkItem), { fresh: true, thenStalls: /^walkthrough$/i.test(fArg) });
          }
          if (runsLine) { say(`No approval cards. ${runsLine}`, 'warn'); if (!/^walkthrough$/i.test(fArg)) for (const l of runRequestsSection()) say(l, 'warn'); armRunPick(); } else say('Nothing waiting for you.', 'ok'); sayMoreOrgs(); if (/^walkthrough$/i.test(fArg)) offerPermissionStalls(); return undefined; // quox#2102; CLI-QUOXON-13: /walkthrough then offers the permission stalls
        }
        if (/^walkthrough$/i.test(fArg)) { // plain approvals walk as cards too, after any session questions
          const plain = flat.filter(x => !isDecision(x));
          if (plain.length && plain.length === flat.length) say(`No session questions; ${plain.length} approval${plain.length === 1 ? '' : 's'} waiting, starting with the first.`, 'warn');
          sayMoreOrgs();
          if (runsLine) say(`Run requests are not in this walkthrough. ${runsLine}`, 'warn'); // CLI-QUOXON-13: how many, and the /run that opens them
          return walkStart(flat.map(approvalAsWalkItem), { fresh: true, thenStalls: true }); // CLI-QUOXON-13: then the permission stalls
        }
        if (/^\d+$/.test(fArg)) { // /approvals N: everything the item carries
          const it = flat[Number(fArg) - 1];
          if (!it) return say(`No such item: [${fArg}] (${flat.length} listed).`, 'warn');
          for (const l of approvalDetail(it, Number(fArg))) say(l);
          say(' ');
          if (isDecision(it)) { R.current.focusedDecision = { n: Number(fArg), id: it.id, at: Date.now() }; return say(`${mark(`/answer ${fArg} ${it.payload.options.map(o => o.key).join('|')}`)} with an optional "note", or ${mark(`/deny ${fArg} <reason>`)}`, 'warn'); }
          return say(`${mark(`/approve ${fArg}`)} or ${mark(`/deny ${fArg} <reason>`)}`, 'warn');
        }
        const keep = filterPredicate(fArg || null, { userId: api.userId?.() || null, conversationId: S.current.ctx.conversationId });
        const shown = new Set(flat.filter(keep));
        const nDec = flat.filter(isDecision).length;
        const cardFirst = nDec > 0 && !fArg; // plain /approvals opens straight on the one-at-a-time card
        if (cardFirst) say(`${nDec} question${nDec === 1 ? '' : 's'} waiting for you.`, 'warn');
        else if (nDec) { const k1 = flat.findIndex(isDecision) + 1; const ks = flat[k1 - 1].payload.options.map(o => o.key).join('|'); say(`${nDec} question${nDec === 1 ? '' : 's'} waiting for you; I take them one at a time below${nDec > 1 ? ' (/yestoall answers every yes/no at once)' : ''}. Typed form: /answer ${k1} ${ks}, with an optional "note".`, 'dim'); }
        const seeOnly = flat.filter(x => notYoursToDecide(x, api.userId?.() || null)); const nOther = flat.length - nDec - seeOnly.filter(x => !isDecision(x)).length; // NOT-YOURS-TO-DECIDE (quox#2225)
        for (const x of seeOnly) say(`· see-only: "${whole(decodeEntities(x.title || x.id))}". ${notYoursToDecide(x, api.userId?.() || null)}`, 'dim');
        if (cardFirst && nOther > 0) say(`${nOther} other approval${nOther === 1 ? '' : 's'} wait${nOther === 1 ? 's' : ''} too: ${mark('/approve N')} or ${mark('/deny N <reason>')}; ${mark('/approvals help')} has the syntax.`, 'dim'); // plain /approvals: the walk takes the questions; the syntax wall lives in /approvals help
        else if (flat.length > nDec || (fArg && !cardFirst)) say(`${flat.length === forMe.length ? `${flat.length} waiting` : `${forMe.length} waiting for you, ${flat.length - forMe.length} raised by you (someone else decides)`}${fArg ? `, ${shown.size} match "${fArg}"` : ''}. ${mark('/approve N')} ${mark('/deny N <reason>')} ${mark('/approvals N')} detail ${mark('/approvals mine|agents|old|<agent>')} (privileged: ${mark('/approve N confirm')}):`, 'warn');
        let n = 0;
        for (const g of groups) {
          const rows = g.items.map(x => ({ x, k: ++n })).filter(r => shown.has(r.x.item) && !cardFirst);
          if (!rows.length) continue;
          say(' ');
          say(`${g.group}:`, 'warn');
          for (const r of rows) { say(approvalRow(r.x.item, r.k, { cols: cols - 2 })); if (notYoursToDecide(r.x.item, api.userId?.() || null)) say('      see-only: someone else decides this one', 'dim'); if (isDecision(r.x.item)) say(' '); }
        }
        if (flat.length && !shown.size) say(`Nothing matches "${fArg}".`, 'warn');
        if (flat.length) say(' ');
        if (shown.size && !(nDec && !fArg)) R.current.listShownAt = Date.now(); // a list, not a card: a bare y/n right after it has no target
        if (nDec && !fArg) walkStart(flat, { fresh: true, quiet: true });
        if (hidden) {
          const others = humanProfiles.filter(h => h !== profile);
          const whoTxt = agentLogin ? `${profile} (an agent login), so it can't approve these` : `${profile}, which cannot act on these`;
          say(`${hidden} more approval${hidden === 1 ? ' is' : 's are'} waiting org-wide. This window is signed in as ${whoTxt}.${others.length ? ` Quit and run: quox -p ${others[0]}${others.length > 1 ? ` (human profiles found: ${others.join(', ')})` : ''}. Or approve in the dashboard Approvals page, or: quox inbox -p ${others[0]} respond <id> --action approve|reject` : ' Approve in the dashboard Approvals page.'}`, 'warn');
          if (agentLogin) offerSwitch(); // one keypress instead of quit and relaunch
        }
        sayMoreOrgs();
        if (runsLine) say(runsLine, 'warn');
        for (const l of runRequestsSection()) say(l, 'warn'); // CLI-QUOXON-13: the run requests themselves, numbered as /run takes them
        if (statsErr) say(`Could not check the org-wide approval count (${statsErr}); the list above is what the inbox returned.`, 'warn');
        return undefined;
      }
      case '/feedback': { // owner 2026-10-15: /feedback goes to the quox.ai feedback API (/gripe stays GitHub)
        if (!api.feedback) return say('/feedback is not available in this mode.', 'warn');
        const fb = feedbackPayload(restArg, version);
        if (!fb) return say('Usage: /feedback <text>  (5 to about 4900 characters; goes to the Quox team at quox.ai)', 'warn');
        for (const l of feedbackPreview(fb)) say(whole(l), 'dim');
        R.current.feedbackAsk = { payload: fb, at: Date.now() };
        return ask('Send it?', { action: 'send the feedback above to https://api.quox.ai/api/feedback (the Quox team)' });
      }
      case '/mouse': {
        const v0 = arg.trim().toLowerCase(), v = subOf('mouse', v0); // the words: slash/subcommands.js
        if (!v0) return say(`Mouse is ${MO.current.on ? 'on' : 'off'}. /mouse ${MO.current.on ? 'off' : 'on'} to change it.${MO.current.on ? ` ${MOUSE_HINT}` : ''}`);
        if (!v) return say('Usage: /mouse on|off', 'warn');
        MO.current.on = v === 'on'; MO.current.drag = null;
        api.saveSetting?.('mouse', v);
        mouseTerm(MO.current.on);
        return say(MO.current.on ? mouseOnNote() : 'Mouse off. Your terminal selects, copies and scrolls as usual again.', MO.current.on ? undefined : 'ok');
      }
      case '/r': case '/reply': {
        if (!R.current.lastSender) return say('Nobody has messaged you in this window yet. /say <slot> <text> starts one.', 'warn');
        if (!restArg) return say(`Usage: /r <text>  (replies to ${R.current.lastSender})`, 'warn');
        return sendToSlot(R.current.lastSender.toLowerCase(), restArg.trim());
      }
      // Dragon verbs (owner 2026-10-15), only where an existing command does exactly that; the rest are an idea, not code.
      case '/mode': { // PLAN MODE (owner 2026-10-16): /mode [ask|plan]; auto is planned, not built
        if (!restArg.trim()) { // same arrow-key chooser as /model; /mode -h still explains
          const cur = normMode(MD.current);
          PK.current.open({ title: 'Mode for this window', rows: MODE_ROWS.map(x => ({ key: `${x.id === cur ? '* ' : '  '}${x.id}`, text: x.text })), sel: MODES.indexOf(cur), hint: '↑↓ select · Enter use · Esc cancel', onPick: (_, i) => command(`/mode ${MODES[i]}`) });
          return undefined;
        }
        const m = modeReply(restArg, MD.current);
        if (m.mode) { MD.current = m.mode; R.current.planAsk = null; bump(n => n + 1); }
        return say(m.text, m.tone || undefined);
      }
      case '/screensaver': return saverStart(); // DRAGONS (owner 2026-12-18): the pantheon full screen; presence untouched, it is not away
      case '/sleep': { // owner typed /sleep first (2026-10-16); it now MEANS sleeping: sessions stop waiting on approvals
        await sleepNow();
        return command('/dragon sleep');
      }
      case '/broadcast-active': return command(`/broadcast --active${restArg ? ` ${restArg}` : ''}`);
      case '/roar': return command(`/broadcast${restArg ? ` ${restArg}` : ''}`);
      case '/soar': return command(`/fleet${restArg ? ` ${restArg}` : ''}`);
      case '/summon': return command(`/attach${restArg ? ` ${restArg}` : ''}`);
      case '/huh': return command(`/dragon explain${restArg ? ` ${restArg}` : ''}`); // owner 2026-10-15: shortcut for /dragon explain
      case '/devservers': { // DEVFLEET: list the dev servers. Handing the terminal to a remote session from inside the TUI is not done here: print the exact command.
        if (!api.devServers) return say('/devservers is not available in this mode.', 'warn');
        let rows; try { rows = await api.devServers(); } catch (e) { return say(`Couldn't list servers: ${e?.message || 'failed'}`, 'warn'); }
        if (!rows.length) return say('No dev servers registered. In a terminal: quox server mark <host> --purpose "main dev"');
        const pick = restArg.trim();
        if (pick) {
          const r = rows.find(x => x.name === pick);
          if (!r) return say(`No dev server "${pick}". /devservers lists them.`, 'warn');
          return say(`To open a Quox window on ${r.name}, run this in a terminal (the TUI does not hand over the terminal yet):\nquox server go ${r.name}`);
        }
        const lines = rows.map(r => `${r.current ? '*' : ' '} ${r.name}  ${r.purpose || '-'}  ${r.project || '-'}  ${r.reachable ? 'reachable' : 'unreachable'}`);
        return say(`${lines.join('\n')}\n* this server. /devservers <name> shows the command to open a Quox window there (quox server go <name>).`);
      }
      case '/slots': return listSlots(subOf('slots', restArg) === 'all');
      case '/mirror': {
        // The Mirror itself: this org's server-built Mirror, what CommanderQ is told every turn (not /mind).
        if (!api.mirror) return say('/mirror is not available in this mode.', 'warn');
        const view = subOf('mirror', restArg) === 'agents' ? 'agents' : null;
        try { dispatch({ type: 'object', obj: { type: 'mirror', data: { ...(await api.mirror()), ...(view ? { view } : {}) } } }); }
        catch (e) { say(mirrorErrorNote(e), 'warn'); }
        return undefined;
      }
      case '/core': case '/health': case '/collector-health': return command('/status'); // owner reached for these first; /health and /core are the dashboard card above when the objects api is there
      case '/walkthrough': return command('/approvals walkthrough');
      case '/waiting': return showWaiting(); // QUOXON ONE-PROMPT: the queue view (read only; never ends a walk)
      case '/withdraw': { // QUOXON (owner 2026-11-16): take back an approval you raised; nobody else is asked
        const mine = S.current.mine || [];
        const want = String(arg || '').trim();
        const hit = want ? mine.find(x => x.inboxItemId === want || (want.length >= 4 && String(x.inboxItemId || '').endsWith(want))) : mine[mine.length - 1];
        const id = hit?.inboxItemId || (want.length >= 20 ? want : null);
        if (!id) return say(mine.length ? `No approval of yours matches "${want}". Yours: ${mine.map(x => x.inboxItemId).join(', ')}` : 'Nothing of yours is waiting to withdraw.', 'warn');
        if (!api.withdraw) return say(`Withdraw it with: quox approvals withdraw ${id}`, 'warn');
        try { await api.withdraw(id); }
        catch (e) { return dispatch({ type: 'error', text: `withdraw: ${e.message}` }); }
        selfIds().add(id); walkAnsweredIds().add(id);
        dispatch({ type: 'approval.withdrawn', inboxItemId: id });
        return say(`Withdrawn: ${whole(hit?.what || hit?.tool || id)}. Nothing will run from it.`, 'ok');
      }
      case '/yestoall': return command(`/approve all${arg ? ` ${arg}` : ''}`); // owner 2026-10-15: alias of /approve all
      case '/authenticate': {
        if (/\d{4,}/.test(restArg)) return say('Never type your PIN after a command. It is asked for in a private card.', 'warn');
        await SUC.current.authenticate(); bump(n => n + 1); return undefined;
      }
      case '/verify-email': return SUC.current.verifyEmail(restArg); // the TUI front of `quox admin users verify-email`: preview, y/N, hidden PIN card, same endpoint
      case '/override': {
        const res = await SUC.current.override(restArg);
        if (res?.override_id && res.enforced) R.current.override = { id: res.override_id, until: Date.parse(res.expires_at) || Date.now() + 300000 };
        return undefined;
      }
      case '/authorise': case '/authorize': {
        if (/\d{4,}/.test(restArg)) return say('Never type your PIN after a command. It is asked for in a private card.', 'warn');
        let authArg = restArg;
        if (!authArg.trim()) { // QUOXON-1191: bare /authorise picks the one item that needs a PIN; with several it lists them
          let li = S.current.inbox;
          if (!li.length) { try { li = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item)); dispatch({ type: 'inbox', items: li }); } catch (e) { return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}); try again or run: quox inbox list` }); } }
          const needs = li.map((x, k) => ((isDecision(x) ? x.payload.high_risk === true && x.payload.options.some(o => o.key === 'y') : (x.payload?.approval_context?.risk === 'high' || x.payload?.high_risk === true)) ? k + 1 : 0)).filter(Boolean);
          if (needs.length === 1) authArg = String(needs[0]);
          else if (needs.length) return say(`${needs.length} items need your PIN, so say which: ${needs.map(k => mark(`/authorise ${k}`)).join(' ')}`, 'warn');
          else if (li.length === 1) authArg = '1'; // DS-010: one thing is waiting; the server decides if it needs the PIN, and /approve asks for it
          else if (li.length) return say(`${li.length} items are waiting and none is marked as needing a PIN up front, so say which to approve with your PIN: ${li.slice(0, 5).map((_, k) => mark(`/authorise ${k + 1}`)).join(' ')}${li.length > 5 ? ' ...' : ''}   (the server asks for the PIN on anything an agent raised)`, 'warn');
          else return say(`Nothing is waiting for your approval, so there is nothing to authorise. ${mark('/approvals')} lists what is open. /authenticate opens a human-present window ahead of time.`, 'warn');
        }
        R.current.authorising = true; // /approve's answer() asks for the PIN first when there is no live step-up
        try { await command(`/approve ${authArg}`); } finally { R.current.authorising = false; }
        return undefined;
      }
      case '/answer': { // quox ask: pick an option of a decision a session asked
        const words = line.trim().split(/\s+/).slice(1);
        const fo = R.current.focusedDecision;
        const pa = parseAnswer(words, { focusN: fo && Date.now() - fo.at < 600000 ? fo.n : null, raw: line.trim().replace(/^\S+\s*/, '') });
        if (pa.bad) return say(`Usage: ${mark('/answer 3 b')} (item number, then the option letter), optionally with a note: ${mark('/answer 3 b "after Friday"')}. Several at once: ${mark('/answer 1 y 2 n')}. List them with ${mark('/approvals')}.`, 'warn');
        if (await listChanged()) return undefined;
        let list = S.current.inbox;
        if (!list.length || (pa.n ? !list[pa.n - 1] : true)) {
          try {
            const cardIds = [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean);
            list = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds }).flatMap(g => g.items.map(x => x.item));
            dispatch({ type: 'inbox', items: list });
          } catch (e) { return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}); try again or run: quox inbox list` }); }
        }
        if (pa.ns) { // QUOXON-1191: /answer 1-5 y, /answer 1,3,4 y: validate all, ask the PIN once if any is high risk
          const keyOf = (k) => pa.keys?.[k] ?? pa.key; // QUOXON-1191b: pairs carry their own y|n per item
          if (pa.ns.some(k => !list[k - 1])) {
            try { list = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item)); dispatch({ type: 'inbox', items: list }); }
            catch (e) { return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}); try again or run: quox inbox list` }); }
          }
          if (pa.note && noteNeedsConfirm(pa.note) && !R.current.noteBypass) { // NOTE-CONFIRM: one card for the whole batch
            const base = pa.keys ? pa.ns.map(k => `${k} ${pa.keys[k]}`).join(' ') : `${pa.ns.join(',')} ${pa.key}`;
            noteCard({ walk: false, batch: true, count: pa.ns.length, cmd: base, key: pa.key, label: pa.keys ? [...new Set(Object.values(pa.keys))].join('/') : pa.key, note: pa.note });
            return undefined;
          }
          const bad = pa.ns.filter(k => !list[k - 1] || !isDecision(list[k - 1]) || !list[k - 1].payload.options.some(o => o.key === keyOf(k)));
          if (bad.length) return say(`Nothing sent. ${bad.map(k => `[${k}]`).join(' ')} ${bad.length === 1 ? 'is' : 'are'} not ${list.length ? `a decision with option "${bad.map(keyOf).filter((v, i, a2) => a2.indexOf(v) === i).join('/')}"` : 'listed'}. Use ${mark('/approvals')} to see the options.`, 'warn');
          const bulkAns = pa.ns.length > 1 && !pa.keys; // explicit per-item pairs (1 y 2 n) name each item and key themselves
          let walkAfter = null;
          const heldNs = bulkAns ? pa.ns.filter(k => keyOf(k) !== 'n' && isHeldFromBulk(list[k - 1])) : []; // a bulk yes never covers a risky ask
          if (heldNs.length) {
            pa.ns = pa.ns.filter(k => !heldNs.includes(k));
            say(`${heldNs.length} risky decision${heldNs.length === 1 ? '' : 's'} held back from the bulk yes (${[...new Set(heldNs.map(k => heldReason(list[k - 1])))].join(', ')}). I will take ${heldNs.length === 1 ? 'it' : 'them'} one at a time, with the full text, after the rest.`, 'warn');
            walkAfter = heldNs.map(k => list[k - 1]);
          }
          const items = pa.ns.map(k => list[k - 1]);
          const gate = pa.ns.some(k => keyOf(k) !== 'n' && list[k - 1].payload.high_risk === true);
          const askPin = async () => { const r = await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject: { line1: `answer ${items.length} decisions ${[...new Set(pa.ns.map(keyOf))].join('/')}`, raisedBy: null, risk: 'high' } }); if (!r.ok) { const err = new Error(declinedText(r.reason)); err.stepUpDeclined = true; throw err; } };
          try { if (gate && !SU.current.token('approve')) await askPin(); }
          catch (e) { return say(`Not answered: ${e.message}. Nothing was sent.`, 'warn'); }
          const okIds = []; const failedK = [];
          for (const k of pa.ns) {
            const x = list[k - 1];
            const go = () => { ownerActed('answer'); return api.answerDecision(x.id, keyOf(k), { note: pa.note || null, stepUp: SU.current.headers('approve'), bulk: bulkAns }); };
            try {
              let res;
              try { res = await go(); }
              catch (e) { if (!(e?.status === 403 && e?.body?.error === 'step_up_required')) throw e; SU.current.drop('approve'); await askPin(); res = await go(); }
              okIds.push(x.id); walkAnsweredIds().add(x.id);
              say(`✔ answered [${k}] ${x.payload.session || 'session'}: ${whole(decodeEntities(x.title || x.id))} -> (${keyOf(k)})`, 'ok');
              if (x.payload.slot && api.slotSay && !slotPostedByServer(res)) await api.slotSay(String(x.payload.slot).toLowerCase(), `Your question "${clip(x.title, 80)}" was answered: ${keyOf(k)}. Read it with: quox ask status ${x.id}`, { from: myLabel() });
            } catch (e) { failedK.push(`[${k}] ${e?.status === 404 || e?.status === 400 ? 'already handled or expired' : e.message}`); if (e?.stepUpDeclined) break; }
          }
          if (failedK.length) say(`Not answered: ${failedK.join('; ')}`, 'warn');
          R.current.focusedDecision = null;
          dispatch({ type: 'inbox', items: list.filter(x => !okIds.includes(x.id)) });
          if (R.current.shownIds) R.current.shownIds = list.filter(x => !okIds.includes(x.id)).map(x => x.id);
          if (walkAfter) walkStart(walkAfter);
          return undefined;
        }
        if (!pa.n) { // no number: fine when exactly one decision is open
          const idx = list.map((x, k) => (isDecision(x) ? k + 1 : 0)).filter(Boolean);
          if (idx.length !== 1) return say(idx.length ? `${idx.length} decisions are open, so say which: ${idx.slice(0, 3).map(k => mark(`/answer ${k} ${list[k - 1].payload.options.map(o => o.key).join('|')}`)).join(' ')}` : 'No decision is waiting for an answer.', 'warn');
          pa.n = idx[0];
        }
        const it = list[pa.n - 1];
        if (!it) return say(`No such item: [${pa.n}] (${list.length} listed).`, 'warn');
        if (!isDecision(it)) { // DS-010 / #1191: a yes or no on an approval goes to /approve or /deny, which asks for the PIN itself
          if (pa.key === 'y') return command(`/approve ${pa.n}`);
          if (pa.key === 'n') return command(`/deny ${pa.n}${pa.note ? ` ${pa.note}` : ''}`);
          return say(`[${pa.n}] is an approval, not a question. Use ${mark(`/approve ${pa.n}`)} or ${mark(`/deny ${pa.n} <reason>`)}.`, 'warn');
        }
        if (!it.payload.options.some(o => o.key === pa.key)) return say(`[${pa.n}] has no option "${pa.key}". Options: ${it.payload.options.map(o => `(${o.key}) ${o.label}`).join(' ')}`, 'warn');
        if (pa.note && noteNeedsConfirm(pa.note) && !R.current.noteBypass) { noteCard({ walk: false, cmd: `${pa.n} ${pa.key}`, key: pa.key, label: it.payload.options.find(o => o.key === pa.key).label, note: pa.note, id: it.id }); return undefined; }
        say(`Answering: ${whole(it.title || it.id)} → ${it.payload.options.find(o => o.key === pa.key).label} (${pa.key})${pa.note ? `, with your note (${pa.note.length} characters)` : ''}`, 'dim'); // DECISION-LABELS: say which question and which option BEFORE it is sent
        let answeredRes = null; // OCULUS-FOUNDATIONS: the server reports whether it already told the asking slot
        try { // QUOXON-1191: a yes to a high-risk ask needs the PIN: ask up front, or on the server's step_up_required, then retry once
          const gate = it.payload.high_risk === true && pa.key !== 'n';
          const subject = { line1: `answer ${String(it.title || "")}`, raisedBy: it.payload.session || null, risk: 'high' };
          const askPin = async () => { const r = await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject }); if (!r.ok) { const err = new Error(declinedText(r.reason)); err.stepUpDeclined = true; throw err; } };
          if (gate && !SU.current.token('approve')) await askPin();
          const go = () => { ownerActed('answer'); return api.answerDecision(it.id, pa.key, { note: pa.note || null, stepUp: SU.current.headers('approve') }); };
          try { answeredRes = await go(); }
          catch (e) {
            if (!(e?.status === 403 && e?.body?.error === 'step_up_required')) throw e;
            SU.current.drop('approve'); await askPin(); answeredRes = await go();
          }
        }
        catch (e) {
          if (e?.stepUpDeclined) return say(R.current.walkSend ? `Not answered: ${e.message}.` : `Not answered: ${e.message}. Run ${mark(`/answer ${pa.n} ${pa.key}`)} again when you can confirm.`, 'warn'); // in a walkthrough the card says what to do next
          if (e?.status === 404 || e?.status === 400) { R.current.goneAsk = it.id; return say(`[${pa.n}] ${expiredText(it)}`, 'accent'); }
          return dispatch({ type: 'error', text: `answer: ${e.message}` });
        }
        say(' ');
        say(`✔ answered [${pa.n}] ${it.payload.session || 'session'}: ${whole(decodeEntities(it.title || it.id))} -> (${pa.key}) ${optionShown(decodeEntities(it.payload.options.find(o => o.key === pa.key).label))}${pa.note ? ` (note: ${whole(pa.note)})` : ''}`, 'ok');
        say(' ');
        R.current.lastAnswered = it.id; walkAnsweredIds().add(it.id);
        if (it.payload.slot && api.slotSay && !slotPostedByServer(answeredRes)) { // WALK-FIXES: the answer is already recorded; the slot post never holds up the next card
          const slotNote = (m) => say(`Answer recorded; could not post it to slot ${it.payload.slot} (${m}). The asker gets it from: quox ask wait ${it.id}`, 'warn');
          const posting = Promise.resolve().then(() => api.slotSay(String(it.payload.slot).toLowerCase(), `Your question "${clip(it.title, 80)}" was answered: ${pa.key}${pa.note ? ` (${pa.note})` : ''}. Read it with: quox ask status ${it.id}`, { from: myLabel() })).then(r => { if (!r?.ok) slotNote(r?.message || 'no reply'); }, e => slotNote(e?.message || 'failed'));
          if (!R.current.walkSend) await posting;
        }
        R.current.focusedDecision = null;
        dispatch({ type: 'inbox', items: list.filter(x => x.id !== it.id) });
        if (R.current.shownIds) R.current.shownIds = list.filter(x => x.id !== it.id).map(x => x.id);
        return undefined;
      }
      case '/approve': case '/deny': {
        const verb = cmd === '/approve' ? 'approve' : 'reject';
        const words = line.trim().split(/\s+/).slice(1);
        const prs = cmd === '/approve' ? parsePairs(words) : null; // QUOXON-1191b: /approve 1 y 2 n, 1y 2n
        if (prs) {
          if (prs.bad) return say(`Could not read "${words.join(' ')}". Use each number once: ${mark('/approve 1 y 2 n')}.`, 'warn');
          let pl = S.current.inbox;
          if (!pl.length || prs.some(x => !pl[x.k - 1])) {
            try { pl = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds: [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean) }).flatMap(g => g.items.map(x => x.item)); dispatch({ type: 'inbox', items: pl }); }
            catch (e) { return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}); try again or run: quox inbox list` }); }
          }
          const missingP = prs.filter(x => !pl[x.k - 1]);
          if (missingP.length) return say(`Nothing sent. ${missingP.map(x => `[${x.k}]`).join(' ')} ${missingP.length === 1 ? 'is' : 'are'} not listed (${pl.length} listed). Use ${mark('/approvals')}.`, 'warn');
          const decP = prs.filter(x => isDecision(pl[x.k - 1])); const plainP = prs.filter(x => !isDecision(pl[x.k - 1]));
          if (decP.length) await command(`/answer ${decP.map(x => `${x.k} ${x.key}`).join(' ')}`);
          for (const x of plainP) await command(x.key === 'y' ? `/approve ${x.k}` : `/deny ${x.k}`);
          return undefined;
        }
        const pd = parseDecision(words, verb, { raw: line.trim().replace(/^\S+\s*/, '') });
        const { confirm, all, agent, reason } = pd; const nums = pd.nums;
        const spec = words.filter(w => w !== 'confirm');
        const usage = `Usage: ${mark(`${cmd} N [N...]`)} | ${mark(`${cmd} 1,2`)}${verb === 'approve' ? ` | ${mark('/approve 1 y 2 n')}` : ''} | ${mark(`${cmd} 1-3`)} | ${mark(`${cmd} all`)} | ${mark(`${cmd} agent <name>`)}${verb === 'reject' ? `   (add a reason after the target: ${mark('/deny 2 wrong host')})` : ''}   (privileged ones need: ${mark(`${cmd} N confirm`)}). List them with ${mark('/approvals')}.`;
        if (pd.bad) return say(`${spec.length ? `Could not read "${spec.join(' ')}". ` : ''}${usage}`, 'warn');
        if (!all && !agent && nums.length && await listChanged()) return undefined;
        let list = S.current.inbox;
        if (!list.length || (!all && nums.some(k => !list[k - 1]))) { // never send the user back to /approvals: fetch the same list, in the same order, ourselves
          try {
            const cardIds = [...S.current.approvals, ...S.current.waiting].map(x => x.inboxItemId).filter(Boolean);
            list = groupApprovals(await api.approvals(), { conversationId: S.current.ctx.conversationId, cardIds }).flatMap(g => g.items.map(x => x.item));
            dispatch({ type: 'inbox', items: list });
          } catch (e) { return dispatch({ type: 'error', text: `Could not check inbox approvals (${e.message}); try again or run: quox inbox list` }); }
        }
        if (!list.length) return say('Nothing is waiting for your approval.', 'warn');
        let targets = all ? list.map((_, k) => k + 1) : [...new Set(nums)];
        if (agent) {
          targets = list.map((it, k) => (matchesAgent(it, agent) ? k + 1 : 0)).filter(Boolean);
          if (!targets.length) return say(`Nothing waiting from "${agent}". ${mark('/approvals agents')} shows who is asking.`, 'warn');
        }
        const privOf = (it) => isPrivileged({ tool: it.payload?.approval_context?.method?.tool, risk: it.payload?.approval_context?.risk, flag: it.payload?.privileged === true || it.payload?.approval_context?.privileged === true, title: it.title });
        const bulkish = Boolean(all || agent || targets.length > 1); const heldRisky = []; const heldDel = [];
        const heldDecisions = []; const done = []; const heldPriv = []; const serverToldSlot = new Set(); const failed = []; const missing = []; const gone = [];
        const label = (k) => { const it = list[k - 1]; return `[${k}] ${approvalSourceLabel(it)}: ${approvalWhat(it)}`; }; // owner 2026-10-15: no repeated who, no cut at all (lines wrap); the server caps summary length
        for (const k of targets) {
          const it = list[k - 1];
          if (!it) { missing.push(k); continue; }
          if (verb === 'approve' && isDestructive(it)) { // a delete is never part of a bulk yes, and a single one needs its name typed
            if (bulkish) { heldDel.push(k); continue; }
            if (R.current.delBypass !== it.id) {
              startDelConfirm(destructiveObject(it), async () => { R.current.delBypass = it.id; try { const n2 = S.current.inbox.findIndex(x => x.id === it.id) + 1; await command(`${cmd} ${n2 || k}`); } finally { R.current.delBypass = null; } });
              continue;
            }
          }
          if (isDecision(it)) {
            if (all || agent) { heldDecisions.push(k); continue; } // a bulk approve never answers a human question for you
            if (verb === 'approve' && bulkish && isHeldFromBulk(it)) { heldRisky.push(k); continue; } // risky asks are never part of a bulk yes
            if (verb === 'approve' && !bulkish && it.payload.options.some(o => o.key === 'y')) say(`Answering: ${it.title || it.id} → ${it.payload.options.find(o => o.key === 'y').label} (y)`, 'dim');
            if (verb === 'approve' && !it.payload.options.some(o => o.key === 'y')) { failed.push(`[${k}] is a question, not yes/no: /answer ${k} ${it.payload.options.map(o => o.key).join('|')}  ${it.payload.options.map(o => `(${o.key}) ${o.label}`).join(' ')}`); continue; }
          }
          if (verb === 'approve' && privOf(it) && !(confirm && !all && !agent)) { heldPriv.push(k); continue; }
          try {
            const dsc = describeInboxItem(it); // APPROVAL-WHAT: record the real action and target, not a clipped title
            const r = await answer({ callId: it.id, inboxItemId: it.id, approvalId: it.approval_id || it.approvalId || null, tool: dsc.tool || whole(it.title || it.id), target: dsc.target, raisedBy: approvalSourceLabel(it), risk: it.payload?.approval_context?.risk || null, consent: bulkish || targets.length > 1 ? null : consentOf(it) }, verb, { batch: true, reason, proactive: Boolean(R.current.authorising) && verb === 'approve', bulk: bulkish && isDecision(it) });
            if (r?.gone) gone.push(k); else if (r?.ok) { done.push(k); R.current.lastAnswered = it.id; if (r.slotPosted) serverToldSlot.add(k); }
          } catch (e) {
            failed.push(`[${k}] ${e.message}`);
            if (e?.stepUpDeclined) { const rest = targets.slice(targets.indexOf(k) + 1).filter(j => list[j - 1]); if (rest.length) failed.push(`${rest.map(j => `[${j}]`).join(' ')} not tried: the PIN was not given, so nothing more was sent`); break; } // DS-010: one PIN ask per batch, a "no" ends it
          }
        }
        if (done.length || gone.length || failed.length || missing.length) say(' ');
        for (const k of done) say(`${verb === 'approve' ? '✔ approved' : '✔ denied'} ${label(k)}${reason ? ` (reason: ${whole(reason)})` : ''}`, 'ok');
        if (gone.length) say(`already handled: ${gone.map(k => `[${k}]`).join(' ')}`, 'accent');
        if (done.length > 1) say(`${verb === 'approve' ? 'Approved' : 'Denied'}: ${done.map(k => `[${k}]`).join(' ')}`, 'ok');
        if (missing.length) say(`No such item: ${missing.map(k => `[${k}]`).join(' ')} (${list.length} listed).`, 'warn');
        for (const f of [...new Set(failed)]) dispatch({ type: 'error', text: `approval: ${f}` });
        for (const k of done) { // quox ask: tell the asking session on its slot, as /answer does
          const it = list[k - 1];
          if (isDecision(it) && it.payload.slot && api.slotSay && !serverToldSlot.has(k)) await api.slotSay(String(it.payload.slot).toLowerCase(), `Your question "${clip(it.title, 80)}" was ${verb === 'approve' ? 'answered: y' : `declined${reason ? ` (${reason})` : ''}`}. Read it with: quox ask status ${it.id}`, { from: myLabel() });
        }
        if (done.length || gone.length || failed.length || missing.length) say(' ');
        const letteredHeld = heldDecisions.filter(k => !list[k - 1].payload.options.some(o => o.key === 'y'));
        const riskyYn = verb === 'approve' ? heldDecisions.filter(k => !letteredHeld.includes(k) && isHeldFromBulk(list[k - 1])) : [];
        const walkKs = [...new Set([...letteredHeld, ...riskyYn, ...heldRisky])].sort((a, b) => a - b);
        const ynShown = heldDecisions.filter(k => !letteredHeld.includes(k) && !riskyYn.includes(k));
        const ynHeld = verb === 'approve' && all && !agent ? ynShown : [];
        if (ynShown.length) say(`${ynShown.length} decision${ynShown.length === 1 ? '' : 's'} left for you to pick: ${ynShown.map(k => `/answer ${k} ${list[k - 1].payload.options.map(o => o.key).join('|')}`).join(', ')} (or /deny ${ynShown.join(',')} <reason>)`, 'warn');
        if (ynHeld.length) { // ONE card for the LOW-RISK y/N decisions only, each listed in full; risky ones were held back for the walkthrough
          for (const k of ynHeld) say(`  [${k}] ${list[k - 1].title || list[k - 1].id}`, 'dim');
          R.current.pendingGrant = { cmd, verb, items: ynHeld.map(k => list[k - 1]), ks: ynHeld, decisions: true, hi: 0, at: Date.now(), thenWalk: walkKs.length ? walkKs.map(k => approvalAsWalkItem(list[k - 1])) : null };
          // fp 728759cbdfd1: the card names EXACTLY what y will send (count + each title, future tense) and what is held back and why; nothing is claimed as done
          const named = (k) => `[${k}] ${clip(whole(list[k - 1].title || list[k - 1].id), 80)}`;
          const sendList = ynHeld.map(named).join(', ');
          const heldList = walkKs.map(k => `${named(k)} (${heldReason(list[k - 1]) || 'lettered'})`).join(', ');
          ask(ynHeld.length === 1 ? `Answer yes to ${sendList}` : `Answer yes to all ${ynHeld.length}?`, { who: '', action: `/answer ${ynHeld.join(',')} y`, reason: `${walkKs.length ? `${walkKs.length} risky or lettered held back for the walkthrough, not sent now: ${heldList}. ` : ''}Nothing is answered until you say y.`, keys: `y will answer yes to ${ynHeld.length === 1 ? 'this 1' : `these ${ynHeld.length}`}: ${sendList} (N cancels)` });
        }
        if (walkKs.length) {
          say(`${walkKs.length} question${walkKs.length === 1 ? '' : 's'} held back from any bulk yes (${[...new Set(walkKs.map(k => heldReason(list[k - 1]) || 'needs a real choice'))].join(', ')}). I will take ${walkKs.length === 1 ? 'it' : 'them'} one at a time, with the full text, each with your own yes.`, 'warn');
          if (!ynHeld.length) walkStart(walkKs.map(k => approvalAsWalkItem(list[k - 1]))); // with a bulk card up, the walkthrough starts once the card is answered
        }
        if (heldDel.length) say(`${heldDel.length} delete${heldDel.length === 1 ? '' : 's'} left for you to confirm one by one: ${heldDel.map(k => `${cmd} ${k}`).join(', ')}`, 'warn');
        if (heldPriv.length && (all || agent)) say(`${heldPriv.length} privileged left: ${heldPriv.map(k => `${cmd} ${k} confirm`).join(', ')}`, 'warn');
        else if (heldPriv.length) { // ask inline instead of sending the user to a second command
          R.current.pendingGrant = { cmd, verb, items: heldPriv.map(k => list[k - 1]), at: Date.now() };
          for (const k of heldPriv) {
            const it = list[k - 1]; const c = it.payload?.approval_context || {};
            const tools = [].concat(c.elevated_tools || c.tools || it.payload?.tools || c.method?.target || []).filter(Boolean).join(', ');
            say(`Grant ${whole(it.title || it.id)} (privileged)${tools ? `: elevated tools ${tools}` : ''}${c.on_behalf_of?.conversation_id ? ' for that conversation' : ''}`, 'warn');
          }
          ask(`Grant ${heldPriv.length === 1 ? 'it' : `all ${heldPriv.length}`}?`, { who: heldPriv.map(k => approvalSourceLabel(list[k - 1])).filter(Boolean)[0] || '', action: `${cmd} ${heldPriv.join(' ')} confirm`, reason: 'privileged: it grants elevated tools.', keys: 'y grants, anything else cancels' });
        }
        return undefined;
      }
      default: {
        if (await extDispatch(cmd, restArg)) return undefined;
        const e = findEntry(cmd);
        if (e?.ext) return say(`${e.usage.split(/\s/)[0]} comes from the ${e.ext} extension, which is not loaded. npm i -g ${e.ext}, then quox ext add ${e.ext}, or /ext on ${e.ext}.`, 'warn');
        if (e && e.status === 'planned') return say(`${e.usage} is planned, not built yet. /help shows what works today.`, 'warn');
        if (!e && await slotNameCommand(cmd, restArg)) return undefined;
        const cliHit = resolveCliSlash(cmd, restArg); // QUOXON-FW: slash words that name a real quox CLI leaf
        if (cliHit) return cliSlashRun(cliHit);
        // Owner 2026-11-16: a bare command group (`/proposals`) shows its subcommands instead of "Unknown command".
        const groupHelp = resolveCliGroupHelp(cmd, restArg);
        if (groupHelp) return cliSlashRun(groupHelp);
        const loose = looseCommand(cmd, restArg);
        if (loose?.run) { say(`ran ${loose.name}`, 'dim'); return command(loose.run); }
        if (loose?.suggest) return say(`Unknown command ${cmd}. Did you mean ${loose.suggest}? (/help lists them)`, 'warn');
        if (loose?.ask) { R.current.askQuox = { text: loose.ask, at: Date.now() }; return ask('Ask Quox instead?', { action: `send as a chat turn: ${loose.ask}`, reason: 'Not a command.' }); }
        const near = nearestCommands(cmd);
        if (!near.length) return say(`Unknown command ${cmd}. Try /help`, 'warn');
        // spelling-only hints keep the plain "/a or /b" line; keyword hints say what each command does
        const byWords = near.some(x => x.kw);
        const viaAlias = (x) => { const en = findEntry(x.name); return en && en.id !== x.name.slice(1) ? `${x.name} (${en.id})` : x.name; }; // an alias names the command it runs
        say(`Unknown command ${cmd}. Did you mean ${byWords ? near.map(x => (x.desc ? `${x.name} (${x.desc})` : x.name)).join(', ') : near.map(viaAlias).join(' or ')}? (/help lists them)`, 'warn');
        if (near.length === 1) { // one strong match: offer it as a y/N card (vetted, never a human-typed command)
          const v = vetSuggestion(near[0].name);
          if (v.ok) { R.current.suggestAsk = { line: v.line, at: Date.now() }; ask(`Run ${v.line}?`, { action: v.line, reason: 'Nearest command to what you typed.' }); }
        }
        return undefined;
      }
    }
  }

  // Closest slots (with host) and agents for a mistyped name, each labelled which is which.
  async function nearbyTargets(name, slots, agents = null) {
    let ag = agents;
    if (!ag && api.agents) { try { ag = await api.agents(); } catch { ag = null; } }
    const out = [];
    const sl = Array.isArray(slots) ? slots : [];
    for (const n of nearest(name, sl.map(x => x.name))) {
      const row = sl.find(x => x.name === n);
      const host = row?.holder_identity ? String(row.holder_identity).replace(/^resident:/, '') : (row?.host_name || row?.hostname || null); // never host_id: an internal id
      out.push(`slot ${n}${host ? ` (${host})` : ''}`);
    }
    const ids = (Array.isArray(ag) ? ag : []).map(a => String(a?.agent_id ?? a?.id ?? a?.name ?? ''));
    for (const n of nearest(name, ids)) out.push(`agent ${n}`);
    return out;
  }

  // QUOXON-ASK y/N/c (owner 2026-10-15 "i need y/n/chat more"): the open composer asks, each with its own answer
  // handler below. An ask counts as open while its 2-minute window runs.
  const ASK_TTL = 120000;
  function openAskStates() {
    const fresh = (x) => (x && Date.now() - (x.at ?? 0) < ASK_TTL ? x : null);
    const W = R.current.pendingWalk; const walkCardSt = W && W.card && Date.now() - W.at < WALK_TTL ? W.card : null; // WALK-FIXES: one card per decision, open as long as the walk (30 min), not the 2-minute ask clock
    return [walkCardSt, ...[R.current.wakeAsk, R.current.pendingGrant, R.current.feedbackAsk, R.current.slotAsk, R.current.slotCreateAsk, R.current.sayLastAsk, R.current.sessionsAsk, R.current.profileAsk, R.current.loginAsk, R.current.neverAsk, R.current.dndAsk, R.current.secretAsk, R.current.limitedAsk, R.current.cliAsk, R.current.deckAsk, R.current.installAsk, R.current.claudeLogoutAsk, R.current.updateAsk, R.current.orgPending, R.current.orgOffer, R.current.hatPending, R.current.recheckAsk, HW.current.card(), RW.current.walk.card(), R.current.suggestAsk && !R.current.suggestLine ? R.current.suggestAsk : null, R.current.objectiveAsk, R.current.handoffAsk, R.current.askQuox, R.current.strayAsk, R.current.planAsk, SC.current.pendingFile, SC.current.reattach, CH.current.pending, SPN.current.pending].map(fresh)].filter(Boolean);
  }
  const askOpen = () => openAskStates().length > 0 || KC.current.pending?.() || SUC.current.pending() || UW.current.pending?.() || BCF.current.pending() || runAskOpen();
  PQ.current.askOpen = askOpen; // quox#1492: the prompt queue (headCard) reads the same open-question state
  /** QUOXON RUN-REQUEST (transcript review 2026-11-11): local questions open on screen, for the status bar. An approval
   *  walk card is an approval (already counted there) and a run request is counted on its own, so neither is here. */
  function localAsksWaiting() {
    const W = R.current.pendingWalk; const walkCard = W && W.card;
    return openAskStates().filter((x) => x !== walkCard).length + (KC.current.pending?.() ? 1 : 0) + (SUC.current?.pending?.() ? 1 : 0) + (UW.current?.pending?.() ? 1 : 0);
  }
  function touchAsks() { for (const x of openAskStates()) x.at = Date.now(); KC.current.touch?.(); SUC.current.touch(); UW.current.touch?.(); }
  // ASK-SETTLE (owner 2026-10-17: "questions should go once answered, or change to answer"): each live ask card is
  // bound to the open state it asks about; once that state is no longer open the card goes and ONE line stays:
  // "✔ Wake it now? yes (00:44)", "⌛ ... expired, not answered", "↷ ... no longer open". Run requests likewise.
  const askBind = React.useRef(new Map()); // card id -> its state object | 'kc' | 'uw' | 'any'
  function askStateOpen(st) {
    if (st === 'kc') return Boolean(KC.current.pending?.());
    if (st === 'uw') return Boolean(UW.current.pending?.());
    if (st === 'any') return askOpen();
    return openAskStates().includes(st);
  }
  function settleRun(rq, outcome, now = Date.now()) {
    SC.current.runCards?.delete(rq.askId);
    dispatch({ type: 'slotmsg.settle', askId: rq.askId, text: settledAskLine(`Run ${whole(String(rq.cmd || ''))}?`, outcome, now), tone: settledAskTone(outcome.kind) });
    refreshStillWaiting(); // same tick as the settle: the restart line is still live and commits with the right count
  }
  function reconcileAsks() {
    const now = Date.now();
    const takeAnswer = () => { const a = R.current.askAnswer; R.current.askAnswer = null; return a && now - a.at < 3000 ? a : null; };
    const bind = askBind.current;
    const cards = [...(S.current.asks || [])].reverse(); // newest first: an answer belongs to the newest card it closes
    for (const cd of cards) {
      if (!bind.has(cd.id)) {
        const taken = new Set(bind.values());
        const st = openAskStates().filter(x => !taken.has(x)).sort((a, b) => (b.at ?? 0) - (a.at ?? 0))[0];
        bind.set(cd.id, st || (KC.current.pending?.() ? 'kc' : UW.current.pending?.() ? 'uw' : 'any'));
      }
      const st = bind.get(cd.id);
      if (askStateOpen(st)) continue;
      if (st && typeof st === 'object' && st.walk && st.walkWhy !== 'next' && st.walkWhy !== 'done') { // a walkthrough card that did not close normally: its line comes from the server
        if (!st.walkWhy) { st.walkWhy = 'lapsed'; st.at = now; walkLapsed(st); } // TUI-CARD-SYNC: left open past its window; never "expired" before the server says so
        if (st.settleText == null && now - (st.at ?? now) < 15000) continue; // still checking
        bind.delete(cd.id); takeAnswer();
        if (st.settleText) dispatch({ type: 'ask.settle', id: cd.id, text: st.settleText, tone: st.settleTone || 'plain' });
        else dispatch({ type: 'ask.settle', id: cd.id, text: '', tone: 'plain', silent: true });
        continue;
      }
      bind.delete(cd.id);
      const expired = st && typeof st === 'object' ? now - (st.at ?? 0) >= ASK_TTL : false;
      if (expired && st === SC.current.reattach && st.slot) R.current.declinedSlot = st.slot; // an unanswered reattach counts as a decline across the auto-restart of this window
      if (st && typeof st === 'object' && st.walkWhy) { // a walkthrough card: a normal end says nothing (the summary does), an interruption says so
        takeAnswer();
        dispatch({ type: 'ask.settle', id: cd.id, text: '', tone: 'plain', silent: true });
        continue;
      }
      const outcome = expired ? { kind: 'expired' } : takeAnswer() || { kind: st === 'any' || st === 'kc' || st === 'uw' ? 'expired' : 'closed' };
      dispatch({ type: 'ask.settle', id: cd.id, text: settledAskLine(askQuestion(cd.text), outcome, now), tone: settledAskTone(outcome.kind) });
    }
    for (const [id, rq] of [...(SC.current.runCards || new Map())]) {
      const live = SC.current.runAsk?.askId === id;
      if (live && runAskOpen()) continue;
      const expired = rq.expiresAt != null && (runNow() >= rq.expiresAt || now >= rq.expiresAt);
      const outcome = expired ? { kind: 'expired' } : (!live && takeAnswer()) || { kind: 'closed' };
      settleRun(rq, outcome, now);
    }
  }
  React.useEffect(() => {
    const t = setInterval(() => { if ((S.current.asks || []).length || SC.current.runCards?.size) reconcileAsks(); if (SC.current.runQueue?.length || SC.current.heldRuns?.length || SC.current.orgHeld?.length || SC.current.wakeWaiting) pumpRunQueue(); }, 1000);
    t.unref?.();
    return () => clearInterval(t);
  }, []);
  /** c or free text while an ask is open: keep it open, send a chat turn about it, and show the same ask again after. */
  function chatAboutAsk(text) {
    const la = R.current.lastAsk;
    const q = la?.question || 'the question above';
    touchAsks();
    R.current.reask = la || null;
    const msg = askChatMessage(text, q);
    touchSeen(); dispatch({ type: 'user', text: /^c(hat)?$/i.test(text.trim()) ? msg : text.trim() }); remember(text); R.current.histIdx = -1;
    runTurn(msg);
  }

  function onEnter(now) {
    if (now - K.current.lastPasteAt < PASTE_GUARD_MS) return; // post-paste guard
    if (now - K.current.cardGoneAt < CARD_GONE_MS) return; // keys meant for the card must not send a turn
    let buf = B.current;
    if (R.current.delConfirm) { // DESTRUCTIVE-CONFIRM: this line is the typed name (a slash command leaves the step)
      const t = buf.text.trim();
      if (!t.startsWith('/')) { B.current = initialBuffer(); bump(n => n + 1); delConfirmLine(t); return; }
      R.current.delConfirm = null;
    }
    if (R.current.rebootOffer) { // AS-18 "Restore them? (y / pick / n)": y runs /restore go, pick shows /restore, n declines
      const ro = R.current.rebootOffer; const t = buf.text.trim();
      const a = !t.startsWith('/') && Date.now() - ro.at < 30 * 60000 ? rebootAnswer(t) : null;
      if (t) R.current.rebootOffer = null; // any other line moves on; the offer is not asked again this boot
      if (a) {
        B.current = initialBuffer(); bump(n => n + 1);
        if (a.run) { echoCmd(a.run); command(a.run); } else say(a.line, 'dim');
        return;
      }
    }
    if (R.current.proposalsDraft && !askOpen()) { // QINTEL /proposals new: this line answers the current question
      const st = R.current.proposalsDraft; const t = buf.text.trim();
      if (t.startsWith('/') && !/^\/cancel$/i.test(t)) R.current.proposalsDraft = null; // another command leaves the draft
      else {
        B.current = initialBuffer(); bump(n => n + 1); echoCmd(t || '(Enter)');
        const r = draftAnswer(st, t, { now: Date.now() });
        const show = (lines) => dispatch({ type: 'bang.out', text: fitLines(lines, cols - 2).join('\n') });
        if (r.cancel) { R.current.proposalsDraft = null; say(r.cancel, 'dim'); return; }
        if (r.error) { say(r.error, 'warn'); return; }
        if (r.st) { R.current.proposalsDraft = r.st; show(r.prompt); return; }
        R.current.proposalsDraft = null;
        show(r.lines);
        cliSlashRun(r.hit);
        return;
      }
    }
    if (R.current.proposalsPickAsk) { // QINTEL: right after /proposals or an item's menu, a bare number picks from it
      const pa = R.current.proposalsPickAsk; const t = buf.text.trim();
      R.current.proposalsPickAsk = null;
      if (/^[1-9][0-9]{0,2}$/.test(t) && !askOpen() && Date.now() - pa.at < PROPOSALS_LIST_MAX_AGE_MS) {
        B.current = initialBuffer(); bump(n => n + 1); echoCmd(t);
        if (pa.kind === 'item') { command(`/proposals ${t}`); return; }
        const m = pa.menu.find((x) => x.key === Number(t));
        if (!m) { say(`No choice ${t}: the menu has 1 to ${pa.menu.length}. /proposals ${pa.n} shows it again.`, 'warn'); return; }
        command(`/proposals ${pa.n} ${m.action === 'read' ? 'open' : m.action}${m.action === 'defer' ? ` ${deferDefault(Date.now())}` : ''}`);
        return;
      }
    }
    if (R.current.sessionsPickAsk) { // AS-5 "Which one? (number or name, Enter to cancel)": this line is the pick
      const pa = R.current.sessionsPickAsk; const t = buf.text.trim();
      R.current.sessionsPickAsk = null;
      if (!t.startsWith('/') && Date.now() - pa.at < 120000) { B.current = initialBuffer(); bump(n => n + 1); sessionsPickAnswer(pa, t); return; }
    }
    if (!buf.text.trim() && R.current.secretAsk) { B.current = { ...initialBuffer(), text: 'y', cursor: 1 }; buf = B.current; } // SECRET-GUARD: Enter alone keeps the credentials out (never "send anyway")
    // y/N/c: Enter alone answers an open ask "no" (the default), as typing n does.
    if (!buf.text.trim() && R.current.pendingWalk && !R.current.denyReason) { say('Type a choice for the card above (s skips, Esc stops). Enter alone answers nothing.', 'dim'); return; } // WALK-FIXES: an empty Enter must never answer "no"
    if (!buf.text.trim() && !R.current.denyReason && !S.current.turn && askOpen()) { B.current = { ...initialBuffer(), text: 'n', cursor: 1 }; buf = B.current; }
    if (buf.text.endsWith('\\')) { edit({ type: 'set', text: buf.text.slice(0, -1) + '\n', keepPastes: true }); return; }
    if (!buf.text.trim()) {
      if (R.current.noteAsk && Date.now() - R.current.noteAsk.at < 300000) { const st = R.current.noteAsk; R.current.noteAsk = null; noteResolve('1', st); return; } // Enter on the note card = the recommended choice
      if (R.current.denyReason) { const d = R.current.denyReason; R.current.denyReason = null; if (Date.now() - d.at < 120000) { answer(d.card, 'reject'); return; } } // Enter on "Reason?" skips it
      if (SC.current.runEdit) { const ra = SC.current.runEdit; SC.current.runEdit = null; say('Edit cancelled. Not run.', 'dim'); declineRun(ra); pumpRunQueue(); return; } // QUOXON RUN-REQUEST
      const s = S.current;
      if (!s.turn && s.pending.length) { dispatch({ type: 'queue.shift' }); runQueued(s.pending[0].text); }
      return;
    }
    const chk = sanitizeForSend(buf);
    if (!chk.ok) { B.current = { ...chk.buffer, undo: buf.undo, redo: buf.redo }; say(chk.note, 'warn'); bump(n => n + 1); return; }
    let text = chk.text.trim();
    const wrapped = joinWrappedSlash(text); // a wrapped paste of "/say slot long text": one command, not a refusal
    if (wrapped && !GRIPE_LINE.test(text)) { text = wrapped.text; say(`joined ${wrapped.lines} lines`, 'dim'); }
    if (R.current.claudeCode && !R.current.claudeCode.pending && !text.startsWith('/')) { // QUOXON terminal login: the line after /claude login is the sign-in code: never chat, never a turn, never history
      const p = R.current.claudeCode; R.current.claudeCode = null;
      B.current = initialBuffer(); R.current.confirmMulti = null; R.current.histIdx = -1; bump(n => n + 1);
      if (Date.now() - p.at > 600000) { say(`That sign-in expired (it waits 10 minutes). Start again: ${CLAUDE_LOGIN_SLASH}`, 'warn'); return; }
      say('◐ signing the server in to Claude', 'dim');
      (async () => { const r = await api.claudeLoginCode(p.id, text); for (const [t, tone] of claudeFinishLines(r, { cmd: CLAUDE_LOGIN_SLASH })) say(t, tone || undefined); })();
      return;
    }
    const ocm = OC.current.focused() ? null : oculusMention(text); // AS-13: @oculus <text> from the main lane: that one line goes to OCULUS, focus stays here
    if (ocm !== null) {
      B.current = initialBuffer(); R.current.histIdx = -1; bump(n => n + 1);
      if (!ocm) { OC.current.focus(); say('OCULUS lane open: plain text goes to OCULUS. Ctrl+] or Esc returns to the main conversation; /oculus off closes it.', 'ok'); OC.current.open(); return; }
      (async () => { if (!OC.current.isOpen()) await OC.current.open(); OC.current.ask(ocm); })();
      return;
    }
    if (OC.current.focused() && !text.startsWith('/') && !text.startsWith('!')) { // AS-13: the OCULUS lane's own conversation; never a main-lane turn or history
      B.current = initialBuffer(); R.current.histIdx = -1; bump(n => n + 1);
      OC.current.ask(text);
      return;
    }
    if (SUC.current.pending() && !text.startsWith('/')) { // the /verify-email y/N preview owns the next plain line: never chat, never a turn, never history (a PIN typed early must go nowhere)
      B.current = initialBuffer(); R.current.confirmMulti = null; R.current.histIdx = -1;
      if (/^(y(es)?|no?)$/i.test(text)) SUC.current.answer(text);
      else { SUC.current.touch(); say('Answer y or n for /verify-email (n cancels). Nothing was sent. The PIN is asked for in a private card after y, never here.', 'warn'); }
      bump(n => n + 1); return;
    }
    const keyHit = looksLikeKey(text);
    if (keyHit) { B.current = initialBuffer(); R.current.confirmMulti = null; say(keyWarning(keyHit), 'warn'); return; } // never sent, never in history
    if (text.startsWith('!') && text.includes('\n')) { // owner 2026-10-15: a wrapped `!git ... push origin\nHEAD:main` ran as two commands
      const joined = text.split('\n').map(l => l.trim()).filter(Boolean).join(' ');
      B.current = { ...initialBuffer(), text: joined, cursor: joined.length }; R.current.confirmMulti = null;
      say(`That ! command arrived on ${text.split('\n').filter(l => l.trim()).length} lines (a wrapped paste?). Joined into one line in the composer: check it, then Enter runs it.`, 'warn');
      bump(n => n + 1); return;
    }
    // QUOXON-SECRET-GUARD: credential-shaped text is never sent, saved or remembered without an explicit "send anyway"
    const sa = R.current.secretAsk;
    if (sa) {
      const ans = askAnswer(text);
      if (ans === 'yes' || ans === 'no') {
        R.current.secretAsk = null; R.current.askAnswer = { kind: ans, at: Date.now() }; queueMicrotask(() => reconcileAsks());
        B.current = initialBuffer(); R.current.confirmMulti = null; R.current.histIdx = -1;
        if (ans === 'yes' && Date.now() - sa.at < 120000) { say('Not sent. Nothing was saved anywhere.', 'ok'); bump(n => n + 1); return; }
        if (ans === 'no') { R.current.secretOk = sa.text; if (sa.text.startsWith('/') && sa.text.includes('\n')) R.current.confirmMulti = true; B.current = { ...initialBuffer(), text: sa.text, cursor: sa.text.length }; bump(n => n + 1); onEnter(now); return; }
        say('That question expired, so nothing was sent. Paste it again if you still mean to.', 'dim'); bump(n => n + 1); return;
      }
      R.current.secretAsk = null; // anything else moves on; the new line is checked on its own below
    }
    if (R.current.secretOk === text) R.current.secretOk = null;
    else {
      R.current.secretOk = null;
      const kinds = secretKinds(text);
      if (kinds.length) {
        B.current = initialBuffer(); R.current.confirmMulti = null; R.current.secretAsk = { at: Date.now(), text };
        say(askText(`This looks like credentials (${kinds.join(', ')}). Don't send it?`, { keys: 'y keeps it out (recommended) · n send anyway', action: 'discard it, nothing is sent or saved', title: 'Credentials in your message' }), 'ask');
        bump(n => n + 1); return;
      }
    }
    const bang = parseBang(text);
    if (bang) { // QUOXON-FW8: the user's own command on their own machine; never a turn, never the server
      if (bang.kind !== 'reserved' && bang.kind !== 'empty' && R.current.bang) { say('A command is still running. Ctrl+C stops it; your draft is kept.', 'warn'); return; }
      B.current = initialBuffer(); R.current.confirmMulti = null; remember(text); R.current.histIdx = -1;
      echoCmd(text); bangCommand(bang, { echoed: true }); bump(n => n + 1); return;
    }
    const s = S.current;
    const isCommand = isOneLineCommand(text);
    const ws = R.current.wokeSwallowed; R.current.wokeSwallowed = null;
    if (ws && !isCommand && !text.startsWith('!') && now - ws.at < 15000 && !askOpen() && !R.current.pendingWalk) { // the key that woke the screen was not typed: this line may be missing its first letter, so nothing goes to the model unless the user means it
      B.current = { ...initialBuffer(), text, cursor: text.length };
      say('Not sent: the key that woke the screen was not typed, so this line may be missing its first letter. Check it, then press Enter to send.', 'warn'); bump(n => n + 1); return;
    }
    if (R.current.dndAsk) { // DND offers: "Turn on do not disturb until morning?" and "Good morning. Turn off do not disturb?"
      const a = R.current.dndAsk;
      const ans = askAnswer(text);
      if (ans === 'yes' || ans === 'no') {
        R.current.dndAsk = null; R.current.askAnswer = { kind: ans, at: Date.now() }; queueMicrotask(() => reconcileAsks());
        B.current = initialBuffer(); R.current.histIdx = -1;
        if (ans === 'yes' && Date.now() - a.at < 600000) { (a.off ? dndOff() : dndOn()).catch(() => {}); return; }
        say(ans === 'yes' ? 'That offer expired. /dnd on turns it on.' : (a.off ? 'Staying on do not disturb. /dnd off ends it.' : 'Not now. /dnd on whenever you like.'), 'dim'); bump(n => n + 1); return;
      }
      if (isCommand) R.current.dndAsk = null;
    }
    if (R.current.neverAsk) { // ONBOARD-P2: "Quox at <url> has never answered. Connect to a different server? y/N", then the address
      const a = R.current.neverAsk;
      if (a.stage === 'offer') {
        const ans = askAnswer(text);
        if (ans === 'yes') {
          R.current.neverAsk = { ...a, stage: 'url', at: Date.now() };
          say(askText('Quox server address (for example https://192.0.2.10:3000)?', { keys: 'Enter or n cancels', action: 'check it is a Quox, then sign you in (the certificate is shown first)' }), 'ask'); return;
        }
        if (ans === 'no' || ans === 'chat') {
          R.current.neverAsk = null;
          say('Still trying quietly. To connect elsewhere any time, run: quox connect <url>', 'dim');
          if (healthRecheck) startupRecheck.current?.(0);
          return;
        }
        if (ans === 'command') R.current.neverAsk = null;
      } else {
        const t = text.trim();
        R.current.neverAsk = null;
        if (!t || /^no?$/i.test(t)) { say('Not connecting. To connect elsewhere any time, run: quox connect <url>', 'dim'); if (healthRecheck) startupRecheck.current?.(0); return; }
        if (!/^https?:\/\//i.test(t)) { say('That is not a web address. Run: quox connect <url> when you have it.', 'warn'); return; }
        say(`Connecting to ${t}…`, 'dim');
        onConnect(t); exit(); return;
      }
    }
    if (R.current.loginAsk) { // "Signed out of X. Sign in now? y/N": y is exactly /login; n or Enter alone dismisses; other chat falls to the signed-out refusal below
      const a = R.current.loginAsk;
      const ans = askAnswer(text);
      if (ans === 'yes' || ans === 'no') {
        R.current.loginAsk = null; R.current.askAnswer = { kind: ans === 'yes' ? 'yes' : 'no', at: Date.now() }; queueMicrotask(() => reconcileAsks());
        if (ans === 'yes' && Date.now() - a.at < signInAskMs) { echoCmd('/login'); command('/login'); return; }
        say('Not now. /login signs in whenever you like.', 'dim'); return;
      }
      if (isCommand) R.current.loginAsk = null;
    }
    if (blocked && !isCommand) { // Z2H-R4: clear the box (else the next /login is appended and refused); Up recalls the message
      remember(text); R.current.histIdx = -1; B.current = initialBuffer(); say(blocked, 'warn'); bump(n => n + 1); return;
    }
    if (text.startsWith('/') && text.includes('\n') && !isOneLineCommand(text) && !R.current.confirmMulti) {
      // commands are one line: never ship a multi-line "/..." draft to the model without an explicit second Enter.
      // The second Enter sends it even after edits (R3 D3: requiring a byte-identical draft swallowed every later Enter).
      R.current.confirmMulti = true;
      if (!R.current.multiWarned) {
        R.current.multiWarned = true;
        say('That draft starts with / but has several lines, so it is not a command. Press Enter again to send it to Quox as chat, or edit it (Esc Esc clears it).', 'warn');
      }
      return;
    }
    R.current.confirmMulti = null; R.current.multiWarned = false;
    B.current = initialBuffer();
    K.current.composerClicked = false;
    if (SC.current.runEdit) { // QUOXON RUN-REQUEST: this line is the edited command; it is shown again verbatim and asked again
      const ra = SC.current.runEdit; SC.current.runEdit = null;
      if (runNow() >= ra.expiresAt) { say(`That run request from ${ra.who} expired while you edited it. Not run.`, 'warn'); pumpRunQueue(); return; }
      const bad = runCmdProblem(text);
      if (bad) { SC.current.runEdit = ra; B.current = { ...initialBuffer(), text, cursor: graphemes(text).length }; say(`Not run: ${bad}. Fix it, or Enter on an empty line to cancel.`, 'warn'); bump(n => n + 1); return; }
      const orig = ra.origCmd ?? ra.cmd;
      const sc = runScriptCheck(text, readScriptHere, runDanger(text));
      armRun({ ...ra, cmd: text, origCmd: orig, edited: text !== orig, danger: sc.danger, script: sc.script || undefined, askId: undefined }, ra.ln || { text: '', from: ra.who });
      return;
    }
    if (R.current.handoffAsk?.bigger && /^(y(es)?|no?|c|keep)$/i.test(text.trim())) { // "Switch this window back to CommanderQ?" y switch / n just this one / c keep asking
      const a = R.current.handoffAsk; R.current.handoffAsk = null;
      const t = text.trim().toLowerCase();
      const kind = t[0] === 'y' ? 'yes' : t[0] === 'n' ? 'no' : 'dismissed';
      R.current.askAnswer = { kind, at: Date.now() }; queueMicrotask(() => reconcileAsks());
      const hs = R.current.handoffStreak;
      if (Date.now() - a.at >= 120000) { say('That offer expired. Nothing changed.', 'dim'); return; }
      if (kind === 'yes') { hs?.clear(); echoCmd('/detach'); command('/detach'); return; }
      if (kind === 'no') { hs?.restart(); runHandoff(a); return; }
      hs?.mute(); say(`Staying with ${a.h.fromName}.`, 'dim'); return;
    }
    if (runAskOpen() && text.trim() === '?') { runExpand(); return; } // the full why, before y/n (never chat, never an answer)
    // ASK-SETTLE: an answer is remembered; the card it closes settles to one line once this line is handled.
    let askDismissed = false; // a chat line that is not a question about the offer answers it by moving on: the card closes itself
    if (R.current.sessionsAsk?.stallWalk && /^(q(uit)?|stop)$/i.test(text.trim())) { // CLI-QUOXON-13: q ends the stall walk; never chat
      R.current.sessionsAsk = null; R.current.askAnswer = { kind: 'no', at: Date.now() }; queueMicrotask(() => reconcileAsks());
      say('Stopped the walk. /sessions stalls lists them again.', 'dim'); return;
    }
    if (askOpen() && !R.current.noteAsk) {
      const o = askOutcomeOf(text, { runWord: runAskOpen() }) || (askAnswer(text) === 'chat' && !S.current.turn && !R.current.pendingWalk && !isAskClarification(text) ? { kind: 'dismissed' } : null);
      const OWN = ['wakeAsk', 'pendingGrant', 'feedbackAsk', 'slotAsk', 'slotCreateAsk', 'sayLastAsk', 'sessionsAsk', 'profileAsk', 'loginAsk', 'neverAsk', 'dndAsk', 'secretAsk', 'limitedAsk', 'cliAsk', 'deckAsk', 'installAsk', 'claudeLogoutAsk', 'updateAsk', 'orgPending', 'orgOffer', 'hatPending', 'recheckAsk', 'suggestAsk', 'askQuox', 'planAsk'];
      const foreign = KC.current.pending?.() || UW.current.pending?.() || HW.current.card() || SC.current.pendingFile || SC.current.reattach || CH.current.pending || SPN.current.pending || runAskOpen();
      if (o?.kind === 'dismissed' && foreign) { /* a card owned by another module keeps its own rules: the line is about it, as before */ }
      else if (o) {
        askDismissed = o.kind === 'dismissed';
        R.current.askAnswer = { ...o, at: Date.now() }; queueMicrotask(() => reconcileAsks());
        if (askDismissed) { if (R.current.limitedAsk) { R.current.limitedDismissed = true; dispatch({ type: 'notify', patch: { providerLines: R.current.limitedBase || [] } }); } for (const k of OWN) R.current[k] = null; } // the offer is gone: the line below is plain chat, not an answer to anything
      }
    }
    // y/N/c: c or any other free text keeps the open ask and asks Quox about it first (never a silent cancel).
    if (R.current.noteAsk) { // NOTE-CONFIRM: the line is the pick (1, 2, 3); anything else leaves the card and nothing was sent
      const st = R.current.noteAsk; R.current.noteAsk = null;
      const pick = ({ 1: '1', 2: '2', 3: '3', y: '1', yes: '1', n: '2', no: '2', e: '3', edit: '3' })[text.trim().toLowerCase()];
      if (Date.now() - st.at < 300000 && pick) { noteResolve(pick, st); return; }
      noteResolve('3', st); // anything else backs out: the whole answer is put back in the composer, never dropped
      say('Not sent. Your answer and note are back in the composer; press Enter to send it, or edit it first.', 'warn');
      return;
    }
    if (!R.current.pendingWalk && !askOpen() && !headCard(S.current) && strayAnswer(text, { queued: AO.current.st.queue.length, walkOpen: false, noticeAt: AO.current.noticeAt, now: Date.now() })) { autoStray(text); return; } // APPROVALS-AUTO: the stray y
    // SIGNED-OUT-SUSPEND (transcript review HIGH, fp 10b1717f3b3d): signed out, the walk card is paused, never answered. A line
    // sends no decision (y still answers the sign-in offer) and /login keeps the walk, so the card comes back after sign-in.
    if (R.current.pendingWalk && signedOutRef.current && !text.startsWith('/') && !(R.current.loginAsk && /^y(es)?$/i.test(text.trim()))) { say(WALK_PAUSED_LINE, 'warn'); return; }
    const walkHeld = R.current.pendingWalk && signedOutRef.current && (!text.startsWith('/') || /^\/login\b/i.test(text.trim())); // y or /login: the walk stays open, paused
    if (R.current.pendingWalk && !walkHeld && !text.startsWith('/')) { walkHandle(text); return; } if (R.current.pendingWalk && !walkHeld && !/^\/waiting\s*$/i.test(text.trim())) walkEnd(`you ran ${text.split(/\s+/)[0]}`); // WALKTHROUGH: the line is the answer to the card on screen; a command ends the walk with its summary
    if (!askDismissed && !S.current.turn && !noAiNow() && askAnswer(text) === 'chat' && askOpen() && !(runAskOpen() && (/^run$/i.test(text.trim()) || (SC.current.runAsk?.editable && /^(e(dit)?|r|run\s+here)$/i.test(text.trim()))))) { chatAboutAsk(text); return; }
    if (SUC.current.answer(text)) return; // y/N after a /verify-email preview
    if (KC.current.answer(text)) return; // y/n after a /watch, /automate or /crystallize preview card
    if (UW.current.answer(text)) return; // y/n after a /undo or /wish card
    if (BCF.current.answer(text)) return; // y/n: send a broadcast again whose last send had an unknown outcome
    if (HW.current.active() && HW.current.answer(text)) return; // CUSTOM-HATS: the next line of a /hat new|edit|delete walk
    if (RW.current.walk.active() && RW.current.walk.answer(text)) return; // ROWS: the next line of a /row new|edit walk
    if (R.current.denyReason) { // the n card asked "Reason? (Enter to skip)": this one line is the reason
      const d = R.current.denyReason; R.current.denyReason = null;
      if (Date.now() - d.at < 120000 && !text.startsWith('/')) { answer(d.card, 'reject', { reason: text.trim() || null }); return; }
    }
    if (R.current.pendingGrant) { // /approve N on a privileged item asked "y/N": this one line is the answer
      const g = R.current.pendingGrant; R.current.pendingGrant = null;
      if (Date.now() - g.at < 120000 && !text.startsWith('/')) {
        if (/^y(es)?$/i.test(text.trim())) {
          (async () => {
            if (g.decisions) g.items = g.items.filter(it => !isHeldFromBulk(it) && !isDestructive(it)); // defence: a risky ask or a delete never rides the bulk card
            if (g.decisions && g.hi) { // one PIN for the whole batch; the token then rides on every item
              const r = SU.current.token('approve') ? { ok: true } : await SU.current.request({ scope: 'approve', orgId: api.orgId?.() || null, subject: { line1: `answer yes to ${g.items.length} decisions (${g.hi} high risk)`, raisedBy: null, risk: 'high' } });
              if (!r.ok) return say(`Not answered: ${declinedText(r.reason)}. Nothing was sent.`, 'warn');
            }
            for (const it of g.items) {
              if (g.decisions) {
                try {
                  const r = await answer({ callId: it.id, inboxItemId: it.id, approvalId: null, tool: whole(it.title || it.id), target: null, raisedBy: it.payload.session || null, risk: it.payload.high_risk ? 'high' : null }, 'approve', { batch: true, bulk: true });
                  walkAnsweredIds().add(it.id); // answered (or already handled): a walk never shows it again
                  if (r?.gone) say(`already handled: ${whole(it.title || it.id)}`, 'accent'); else if (r?.self) { /* the one self-raised line is already shown */ } else say(`✔ answered yes: ${whole(it.title || it.id)}`, 'ok');
                  if (r?.ok && !r.slotPosted && it.payload.slot && api.slotSay) await api.slotSay(String(it.payload.slot).toLowerCase(), `Your question "${clip(it.title, 80)}" was answered: y. Read it with: quox ask status ${it.id}`, { from: myLabel() });
                } catch (e) { dispatch({ type: 'error', text: `approval: ${e.message}` }); if (e?.stepUpDeclined) return; }
                continue;
              }
              try { const r = await answer({ callId: it.id, inboxItemId: it.id, approvalId: it.approval_id || it.approvalId || null, tool: whole(it.title || it.id), target: null }, g.verb); if (!r?.self) say(`✔ Granted ${whole(it.title || it.id)}`, 'ok'); }
              catch (e) { dispatch({ type: 'error', text: `approval: ${e.message}` }); }
            }
            if (g.thenWalk) walkStart(g.thenWalk); // WALK-FIXES: the ONE start, once the yeses are in (it used to start here AND straight away: two cards)
          })();
        } else { say('Cancelled; nothing granted.', 'dim'); if (g.thenWalk) { const w = g.thenWalk; setTimeout(() => walkStart(w), 0); } }
        return;
      }
    }
    if (R.current.feedbackAsk) { // /feedback showed the exact payload and asked "Send it? y/N"
      const a = R.current.feedbackAsk; R.current.feedbackAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) {
        say('Sending to quox.ai…', 'dim');
        (async () => {
          const r = await api.feedback(a.payload, { version });
          if (!r?.ok) say(`Feedback not sent: ${r?.message || 'failed'}`, 'warn');
          else say(`✔ Sent to the Quox team at quox.ai${r.id != null ? ` (feedback #${r.id})` : ''}. Thank you.`, 'ok');
        })();
        return;
      }
      if (!text.startsWith('/')) { say('Not sent.', 'dim'); return; }
    }
    if (R.current.wakeAsk) { // "<slot> hasn't replied ... Wake it now? y/N/c": y pokes it (/poke = an urgent page that wakes it)
      const a = R.current.wakeAsk; R.current.wakeAsk = null;
      if (askAnswer(text) === 'yes' && Date.now() - a.at < 120000) { echoCmd(`/poke ${a.slot}`); command(`/poke ${a.slot}`); return; }
      if (!text.startsWith('/')) { say('Not woken.', 'dim'); return; }
    }
    if (R.current.profileAsk) { // PROFILE-SWITCH "Switch? y/N/c": only y switches
      const a = R.current.profileAsk; R.current.profileAsk = null;
      if (askAnswer(text) === 'yes' && Date.now() - a.at < 120000) { switchTo(a.name, a.then || null); return; }
      if (!text.startsWith('/')) { say(`Not switched. This window stays ${WHO.current.profile}.`, 'dim'); return; }
    }
    if (R.current.limitedAsk) { // "Switch to <model>? y/N" under the limited banner: y is exactly /model <name>; anything else dismisses it
      const a = R.current.limitedAsk; R.current.limitedAsk = null;
      if (askAnswer(text) === 'yes' && Date.now() - a.at < 120000) { echoCmd(`/model ${a.id}`); command(`/model ${a.id}`); return; }
      R.current.limitedDismissed = true; dispatch({ type: 'notify', patch: { providerLines: R.current.limitedBase || [] } });
      if (!text.startsWith('/')) { say(`Staying on the current model. /model ${a.id} switches whenever you like.`, 'dim'); return; }
    }
    if (R.current.sayLastAsk) { // SAY-LAST-TARGET "Send to <slot>? y send · n cancel": y sends the whole text
      const a = R.current.sayLastAsk; R.current.sayLastAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { sendToSlot(a.slot, a.text); return; }
      if (!text.startsWith('/')) { say('Not sent.', 'dim'); return; }
    }
    if (R.current.sessionsAsk) { // AS-5 "Go into VULCAN? / Stop VULCAN?" (yes or no): y acts
      const a = R.current.sessionsAsk; R.current.sessionsAsk = null;
      if (a.verb === 'stallwalk') { // CLI-QUOXON-13: "Walk them?" / "N more are quiet: walk those too?" / /walkthrough's offer
        if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { stallWalkStart(a.stalled, a.stage === 'walkthrough' ? 'walkthrough' : a.stage === 'more' ? 'rest' : 'stalls'); return; }
        if (!text.startsWith('/')) { say('Left them.', 'dim'); return; }
      } else if (a.stallWalk && !/^y(es)?$/i.test(text.trim()) && !text.startsWith('/')) { // n (or Enter) is the next stall
        stallWalkStep(a.stallWalk); return;
      }
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { sessionsAct(a).catch((e) => say(`Not done: ${e?.message || 'failed'}.`, 'warn')); return; }
      if (!text.startsWith('/')) { say(a.verb === 'kill' || a.verb === 'restart' ? 'Kept running.' : a.verb === 'start' ? 'Not started.' : a.verb === 'rally' ? 'Nobody was nudged.' : 'Stayed here.', 'dim'); return; }
    }
    if (R.current.slotCreateAsk) { // "No slot X. Create it? y/N/c" from a /slot near miss: y runs /slot X --create
      const a = R.current.slotCreateAsk; R.current.slotCreateAsk = null;
      if (askAnswer(text) === 'yes' && Date.now() - a.at < 120000) { const l = `/slot ${a.nm} --create`; echoCmd(l); command(l); return; }
      if (!text.startsWith('/')) { say('No slot created.', 'dim'); return; }
    }
    if (R.current.slotAsk) { // "Take it over? y/N" from /slot
      const a = R.current.slotAsk; R.current.slotAsk = null;
      if (/^y(es)?$/i.test(text.trim())) { takeSlot(a.nm, true); return; }
      if (!text.startsWith('/')) { say('Left it alone.', 'dim'); return; }
    }
    if (CH.current.answer(text) || SPN.current.answer(text)) return; // /challenge: "Resolve these? y/N"
    if (R.current.updateAsk) { // /update: "Update now and restart? y/N/c"; y hands the terminal to the update, then restarts
      const a = R.current.updateAsk; R.current.updateAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) {
        if (S.current.turn) { say('A turn is running. Wait for it, then /update.', 'warn'); return; }
        say(`Updating: ${a.plan.command.display} runs in this terminal, then quox restarts into this conversation.`, 'dim');
        doRestart({ update: a.plan }); return;
      }
      if (!text.startsWith('/')) { say('Not updated. Nothing was changed.', 'dim'); return; }
    }
    if (R.current.deckAsk) { // LAZY PATH: "quoxdeck needs: ... Install now? y/N" (typing y is the authorization; sudo is the user's own)
      const a = R.current.deckAsk; R.current.deckAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) {
        const run = (st) => new Promise((resolve) => {
          const hold = { deck: true }; R.current.bang = hold;
          setTimeout(() => {
            if (R.current.bang === hold) R.current.bang = null;
            const r = handOverRun({ cmd: st.cmd, env, cwd: process.cwd(), stdout, setRawMode: isRawModeSupported ? setRawMode : null, spawn: runSpawn, resume: mouseResume() });
            bump(n => n + 1); resolve({ code: r.error ? 1 : r.code, error: r.error });
          }, runHandOverDelayMs);
        });
        runDeckOffer(a.offer, { run: (st) => st.cmd === `quox ext add quoxdeck` ? Promise.resolve(extAdd('quoxdeck').ok ? { code: 0 } : { code: 1 }) : run(st), say: (t, tone) => say(t, tone || 'dim'), rerun: async () => { echoCmd('/deck on'); command('/deck on'); } }).catch(() => {});
        return;
      }
      if (!text.startsWith('/')) { say(declineText(a.offer), 'dim'); return; }
    }
    if (R.current.claudeLogoutAsk) { // QUOXON terminal login: "Sign this server out of Claude? y/N" (typing y is the authorization)
      const a = R.current.claudeLogoutAsk; R.current.claudeLogoutAsk = null;
      if (askAnswer(text) === 'yes' && Date.now() - a.at < 120000) {
        (async () => {
          const r = await api.claudeLogout();
          if (!r?.ok) say(claudeRefusal(r, { cmd: '/claude logout', verb: 'sign this server out of Claude' }), 'warn');
          else say(`✔ Signed out${r.signed_out ? ` ${r.signed_out}` : ''}. Sign in again: ${CLAUDE_LOGIN_SLASH}`, 'ok');
        })();
        return;
      }
      if (!text.startsWith('/')) { say('Still signed in. Nothing changed.', 'dim'); return; }
    }
    if (R.current.installAsk) { // LAZY-AI-CLI: "Claude Code isn't installed on this server. Install it now? y/N" (typing y is the authorization)
      const a = R.current.installAsk; R.current.installAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { installNow(a); return; }
      if (!text.startsWith('/')) { say(`Not installed. Nothing was downloaded.`, 'dim'); nextInstallOffer(); return; }
    }
    if (R.current.cliAsk) { // QUOXON-FW: a slash word named a WRITE quox command: "Run it? y/N" (typing y is the authorization)
      const a = R.current.cliAsk; R.current.cliAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { if (R.current.bang) say('A command is still running. Ctrl+C stops it.', 'warn'); else bangCommand(a.bang); bump(n => n + 1); return; }
      if (!text.startsWith('/')) { say('Not run.', 'dim'); return; }
    }
    if (R.current.consentAsk && !text.startsWith('/')) { // "needs the lawful basis: type it now" after approving a contact-consent card
      const a = R.current.consentAsk; R.current.consentAsk = null;
      const basis = text.trim();
      if (!basis || /^no?$/i.test(basis) || Date.now() - a.at > 600000) { say(`No consent recorded. Contact with ${a.recipient} via ${a.channel} stays denied by default.`, 'dim'); return; }
      const pr = a.proposed || {};
      const body = { recipient: a.recipient, channel: a.channel, basis };
      for (const k of ['purpose', 'quiet_start', 'quiet_end', 'tz_offset_minutes', 'min_interval_minutes', 'max_per_day']) if (pr[k] !== undefined && pr[k] !== null && pr[k] !== '') body[k] = pr[k];
      (async () => {
        try {
          const r = await api.grantContactability(body);
          if (!r || r.granted !== true) { say(`Consent NOT recorded for ${a.recipient} via ${a.channel}: the server did not confirm it.`, 'warn'); return; }
          say(`Consent recorded: ${a.recipient} via ${a.channel}, basis "${basis}". Evidence: consent artifact ${r.consent_artifact_id || '(no id returned)'}.`, 'ok');
        } catch (e) { say(`Consent NOT recorded for ${a.recipient} via ${a.channel} (${e?.status ? `HTTP ${e.status}: ` : ''}${e?.body?.message || e?.message || 'failed'}).`, 'warn'); }
      })();
      return;
    }
    if (R.current.hatPending && !text.startsWith('/')) { // "Put on the NSOC hat? y/N" from /hat: y switches (/hat yes still works)
      const a = R.current.hatPending;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - (a.at || 0) < 120000) { command('/hat yes'); return; }
      R.current.hatPending = null; say('Hat not changed.', 'dim'); return;
    }
    if (R.current.recheckAsk && !text.startsWith('/')) { // quox#1494 "Check again? y/N" after NOT recorded: y reads it back, nothing is re-sent
      const a = R.current.recheckAsk; R.current.recheckAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - (a.at || 0) < 120000) { recheckApproval(a.card); return; }
      say(`Not checked again. quox approvals result ${a.card.approvalId} reads it any time.`, 'dim'); return;
    }
    if (R.current.orgPending && !text.startsWith('/')) { // "Switch to X? y/N" from /org switch: y switches (/org yes still works)
      const a = R.current.orgPending;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - (a.at || 0) < 120000) { command('/org yes'); return; }
      R.current.orgPending = null; say(`Not switched. Still in ${R.current.orgName ?? org ?? 'the same org'}.`, 'dim'); return;
    }
    if (R.current.orgOffer && !text.startsWith('/')) { // "N approvals waiting in <Org>. Switch to it? y/n": y = the /org switch path, then /approvals there
      const a = R.current.orgOffer; R.current.orgOffer = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - (a.at || 0) < 120000) {
        (async () => { await switchOrgNow({ id: a.id, name: a.name }); if ((R.current.orgId ?? api.orgId?.() ?? null) === a.id) command('/approvals'); })();
        return;
      }
      say(orgOfferDeclinedNote(a, R.current.orgName ?? org), 'dim'); return;
    }
    if (R.current.suggestAsk) { // "Run /slot hitl? y/N" from terminal_suggest_command: y runs it as if typed (normal command path)
      const a = R.current.suggestAsk; R.current.suggestAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { const v = vetSuggestion(a.line); if (v.ok) { R.current.preConfirmed = v.id === 'org' ? 'org' : null; echoCmd(v.line); command(v.line); bump(n => n + 1); } return; }
      if (!text.startsWith('/')) { say('Not run.', 'dim'); return; }
    }
    if (R.current.objectiveAsk) { // "Make this an objective that runs until done?" (yes or no): yes creates + starts it, no does nothing
      const a = R.current.objectiveAsk; R.current.objectiveAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { runObjective(a); return; }
      if (!text.startsWith('/')) { say('No objective made.', 'dim'); return; }
    }
    if (R.current.handoffAsk) { // "Hand this question to CommanderQ?" (yes or no): yes asks it once, the attach stays
      const a = R.current.handoffAsk; R.current.handoffAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { runHandoff(a); return; }
      if (!text.startsWith('/')) { say('Not handed over.', 'dim'); return; }
    }
    if (R.current.planAsk) { // PLAN MODE: "Run this plan now? y/N/c": y switches back to ask and sends the go-ahead
      const a = R.current.planAsk; R.current.planAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { MD.current = 'ask'; bump(n => n + 1); say('mode ask first: running the plan.', 'dim'); submit(PLAN_GO); return; }
      if (!text.startsWith('/')) { say('Not run. Still plan only (/mode ask to switch).', 'dim'); return; }
    }
    if (R.current.strayAsk) { // TUI-INPUT: "Did you mean /help? y/N/c" before a queued "n/help" is sent: y runs the command, n sends it as typed
      const a = R.current.strayAsk; R.current.strayAsk = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { echoCmd(a.command); command(a.command); return; }
      if (/^no?$/i.test(text.trim()) && Date.now() - a.at < 120000) { runQueued(a.text, { checked: true }); return; }
    }
    if (R.current.askQuox) { // an unknown "/words ..." offered to ask Quox: "y/N"
      const a = R.current.askQuox; R.current.askQuox = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - a.at < 120000) { submit(a.text); return; }
      if (!text.startsWith('/')) { say('Not sent.', 'dim'); return; }
    }
    if (SC.current.pendingFile) { // /send found secret-shaped values: "y/N" (send redacted)
      const pf = SC.current.pendingFile; SC.current.pendingFile = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - pf.at < 120000) { sendToSlot(pf.slot, fileMessage({ name: pf.f.name, body: pf.f.redacted, size: Buffer.byteLength(pf.f.redacted) }), { draft: null }); return; }
      if (!text.startsWith('/')) { say('Not sent.', 'dim'); return; }
    }
    if (SC.current.reattach) { // startup "Reattach to slot X? y/N"
      const ra = SC.current.reattach; SC.current.reattach = null;
      if (/^y(es)?$/i.test(text.trim())) { takeSlot(ra.slot, ra.take); return; }
      if (/^no?$/i.test(text.trim())) { R.current.declinedSlot = ra.slot; say('Left it.', 'dim'); return; }
    }
    if (SC.current.runAsk) { // SLOT-RUN: "Run it? y/N/c" (or "run" for a dangerous one) on a slot sender's command
      const ra = SC.current.runAsk;
      const v = runAnswer(text, ra);
      if ((v === 'run' || v === 'run-here' || v === 'needs-run' || v === 'edit') && (R.current.composerAt ?? 0) < (ra.at ?? 0)) { // RUN-KEYSTROKE: text typed before this card opened is never its answer
        say(`That was typed before ${ra.who}'s run request opened, so it was not taken as an answer. Press y to run it.`, 'warn'); bump(n => n + 1); return;
      }
      transcript?.action({ type: 'run.reply', id: ra.askId, requestId: ra.id ?? null, text }); // RUN-KEYSTROKE (FND_01M7DX80X9FKJ5NTY27B178TW3): every run-request answer is the person's own recorded keystroke
      if (ra.ownerRouted && runNow() < ra.expiresAt && (v === 'run' || v === 'run-here' || v === 'no')) { // QUOXIDENTITY AS-10(e): an org owner decides it
        if (!ra.ownerOk || SC.current.ownerRole === 'not_owner') { // refused here (the server refuses it too), and the line says what to do
          if (v === 'no') { SC.current.runAsk = null; settleRun(ra, { kind: 'closed' }); say(`Left for an org owner. ${ownerOnlyLine(ra.id)}`, 'dim'); pumpRunQueue(); return; }
          say(`Not run here. ${ownerOnlyLine(ra.id)}`, 'warn'); bump(n => n + 1); return;
        }
        if (v === 'no') { SC.current.runAsk = null; transcript?.bang?.(ra.cmd, 'declined'); say('Not run.', 'dim'); ownerDecline(ra); pumpRunQueue(); return; }
        if (R.current.bang) { say('A command is still running. Ctrl+C stops it, then answer again.', 'warn'); return; }
        SC.current.runAsk = null; R.current.askAnswer = null; settleRun(ra, { kind: 'yes' });
        ownerRunHere(ra); return;
      }
      if (runNow() >= ra.expiresAt) { // runNow: the run-ask clock (a prop so a test can move it 10 minutes without freezing Date.now)
        SC.current.runAsk = null;
        if (v === 'run' || v === 'run-here' || v === 'needs-run' || v === 'no') { say(`That run request from ${ra.who} expired (run requests last 10 minutes). Not run; ask them to send it again.`, 'warn'); pumpRunQueue(); return; }
      } else if (v === 'run' || v === 'run-here') { // QUOXON RUN-REQUEST (owner 2026-11-11): y/run in the background, r/run here interactive
        SC.current.runAsk = null; const mode = v === 'run' && ra.editable ? 'background' : 'interactive';
        if (!(mode === 'interactive' && R.current.bang)) { R.current.askAnswer = null; settleRun(ra, { kind: mode === 'background' ? 'background' : 'here' }); }
        runSlotCommand({ ...ra, mode }); return;
      }
      else if (v === 'needs-run' && uncheckedRefusal(ra)) { // AS-24: said once per run request (it was said again on every y/r/run that did not run it); still not run
        if (ra.uncheckedSaid) say('Still not run (see above).', 'dim'); else { ra.uncheckedSaid = true; say(uncheckedRefusal(ra), 'warn'); }
        return;
      }
      else if (v === 'needs-run') { say(ra.editable && ra.needsTerminal ? `Not run yet. ${ra.danger ? `${ra.danger}. ` : ''}This needs your terminal, so type run here to run it here, in this terminal, or n to skip.` : ra.editable ? `Not run yet. ${ra.danger}, so type run to run it in the background, or run here to run it here, interactive, or n to skip.` : `Not run yet. ${ra.danger}, so type run to run it, or n to skip.`, 'warn'); return; }
      else if (v === 'no') { SC.current.runAsk = null; transcript?.bang?.(ra.cmd, 'declined'); say('Not run.', 'dim'); declineRun(ra); pumpRunQueue(); return; }
      else if (v === 'edit') { // QUOXON RUN-REQUEST: the command goes into the composer; what you send is what runs, recorded as edited
        SC.current.runAsk = null; SC.current.runEdit = ra; settleRun(ra, { kind: 'edited' });
        B.current = { ...initialBuffer(), text: ra.cmd, cursor: graphemes(ra.cmd).length };
        say(`Edit ${ra.who}'s command, then Enter: what you send is what runs, and ${ra.who} is told it was edited. Enter on an empty line cancels.`, 'warn');
        bump(n => n + 1); return;
      }
    }
    if (SC.current.rerunOffer && !SC.current.runAsk) { // RUN-TTY: "this needs your terminal, press r to run it there"
      const o = SC.current.rerunOffer; const t = text.trim(); const live = runNow() < o.expiresAt;
      const reply = () => transcript?.action({ type: 'run.reply', id: o.ra.askId, requestId: o.ra.id ?? null, text }); // VULCAN LOW: the rerun answer is a recorded keystroke, like every run answer
      if (live && (o.ra.danger ? /^run\s+here$/i.test(t) : /^(r|run\s+here)$/i.test(t))) {
        // startOk: the first key of this answer was typed into an empty composer after the offer armed, not held, not a repeat
        if (o.startOk !== true) { o.startOk = false; say(`Not run again: that ${o.ra.danger ? 'answer' : 'r'} came too soon after this appeared, or was a held or repeated key. ${o.ra.danger ? 'Type run here' : 'Press r'} again.`, 'warn'); return; }
        reply(); SC.current.rerunOffer = null; runSlotCommand({ ...o.ra, rerunExpiresAt: o.expiresAt, rerunArmedAt: o.armedAt, rerunHeldKey: o.heldKey }); return;
      }
      if (live && o.ra.danger && /^r$/i.test(t)) { reply(); say(`Not run again yet. ${o.ra.danger}, so type run here to run it here, in this terminal, or n to leave it.`, 'warn'); return; }
      SC.current.rerunOffer = null;
      if (live && /^no?$/i.test(t)) { reply(); say('Not run again.', 'dim'); return; }
    }
    if (R.current.runPickAt && !text.startsWith('/')) { // quox#2102 (owner 2026-12-04: y after /waiting interrupted his turn): y opens the first run request
      const pk = R.current.runPickAt; R.current.runPickAt = null;
      if (/^y(es)?$/i.test(text.trim()) && Date.now() - pk.at < 600000 && !runAskOpen()) { remember(text); R.current.histIdx = -1; echoCmd(`/run ${pk.n}`); command(`/run ${pk.n}`); return; }
    }
    { const ls = R.current.listShownAt; R.current.listShownAt = null; // APPROVALS-UX: y/n right after a list (not a card) is not chat to the agent
      if (ls && Date.now() - ls < 600000 && /^(y(es)?|no?)$/i.test(text.trim())) { remember(text); R.current.histIdx = -1; say('Which one? /approve 1 or /approvals 1 to see it.', 'warn'); R.current.listShownAt = ls; return; } }
    if (isOneLineCommand(text)) { if (/^\/org\s+(switch\s+\S|back\s*$|-\s*$)/i.test(text.trim())) R.current.typedOrg = text.trim(); PL.current.submitted(buf.text); remember(text); R.current.histIdx = -1; echoCmd(text); command(text); return; } // Up recalls commands too
    if (!SC.current.active && BARE_COMMAND_WORDS.has(text.toLowerCase()) && findEntry('/' + text.toLowerCase())?.kind === 'command') { // owner 2026-10-26 18:22: "clear" went to the model as chat. Offer the command BEFORE anything is sent; n sends it as chat.
      const line = '/' + text.toLowerCase();
      remember(text); R.current.histIdx = -1;
      R.current.strayAsk = { text, command: line, at: Date.now() };
      ask(`Run ${line}?`, { action: line, reason: `"${text}" is a command word. n sends it to Quox as chat instead.` });
      return;
    }
    const attachSlot = !SC.current.active && !s.turn && api.slots ? parseSlotAttach(text) : null;
    if (attachSlot) { remember(text); R.current.histIdx = -1; offerSlotAttach(attachSlot, text); return; } // "attach to hitl slot": offer /slot hitl, no model turn
    const roomSend = api.slotSay ? parseRoomSend(text) : null;
    if (roomSend) { // QUOXON-ROOMS: #room text posts, bare #room makes it the default target
      remember(text); R.current.histIdx = -1;
      if (roomSend.text) postRoom(roomSend.room, roomSend.text); else setActiveRoom(roomSend.room);
      return;
    }
    if (SC.current.active && text.trim() === '#') { SC.current.active = null; say('Back to Quox: plain lines go to the model again.', 'ok'); return; }
    if (SC.current.active && api.slotSay && !text.startsWith('!') && !text.includes('\n')) { // default room target
      remember(text); R.current.histIdx = -1;
      postRoom(SC.current.active, text.trim()); return;
    }
    const atSend = parseAtSend(text);
    if (atSend && api.slotSay) { // QUOXON-MESH: @slot text goes straight to the slot, no model turn, even mid-turn
      remember(text); R.current.histIdx = -1;
      sendToSlot(atSend.slot, atSend.text); return;
    }
    if (R.current.askArmed && !s.turn) { // /dragon ask with no question: this one line goes to the dragon
      R.current.askArmed = false; R.current.dragonTalk = null; touchSeen(); dispatch({ type: 'user', text });
      remember(text); R.current.histIdx = -1; dragonTurn(DRAGON_ANSWERS, askPrompt(text)); return;
    }
    if (s.turn && alreadyQueued(text, { pending: s.pending, steering: s.steering, waiting: R.current.waitingServer })) { say('Already queued: that exact message is waiting to send.', 'dim'); return; } // TUI-INPUT: Enter again on the same queued text adds no copy
    if (s.turn && !R.current.caps.steer) { // steering already refused for this turn: queue, say so once
      dispatch({ type: 'queue.add', text });
      if (!R.current.steerNoted) { R.current.steerNoted = true; say(STEER_OFF_NOTE, 'warn'); }
      return;
    }
    if (s.turn) { steer(text); return; }
    submit(text);
  }

  /**
   * QUOXON-FW15: y/n answer the shown card, but ONLY while the composer is empty (no draft, not mid-command). With a draft
   * they are ordinary text, which is what stops a stray keystroke approving. A privileged (or undescribable) card needs
   * two deliberate presses: y, then y again; any other key cancels. Returns true when the key was consumed.
   */
  // ---- QUOXON-MOUSE ------------------------------------------------------------------------------
  /** Turn tracking on or off at the terminal (TTY only). On also arms an exit hook so a crash never leaves it on. */
  function mouseTerm(on) {
    const M = MO.current;
    if (!stdout?.isTTY || Boolean(on) === M.tty) return;
    try { stdout.write(on ? MOUSE_ON : MOUSE_OFF); } catch { /* closed */ }
    M.tty = Boolean(on);
    if (on && !M.exitFn) { M.exitFn = () => { try { writeSync(process.stdout.fd ?? 1, (MO.current.view ? ALT_OFF : '') + MOUSE_OFF); } catch { /* closed */ } }; process.once('exit', M.exitFn); }
    if (!on && M.exitFn) { process.removeListener('exit', M.exitFn); M.exitFn = null; }
  }
  /** What a run hand-over writes when it takes the terminal back (tracking was turned off for the child). */
  function mouseResume() { return MO.current.tty ? MOUSE_ON : ''; }
  /** The terminal's cursor row (DSR), or null when it does not answer in time. */
  function cursorRow() {
    return new Promise((res) => {
      const t = setTimeout(() => { MO.current.onCursor = null; res(null); }, DSR_TIMEOUT_MS);
      MO.current.onCursor = (row) => { clearTimeout(t); MO.current.onCursor = null; res(row); };
      try { stdout.write(DSR); } catch { clearTimeout(t); MO.current.onCursor = null; res(null); }
    });
  }
  /** -> what Ink drew under screen cell (x, y): { text, col, inFrame, frameRow, frameLines, rowsBelow } | null. */
  async function locate(x, y, row = null) {
    if (mouseScreen) return mouseScreen.at(x, y);
    const scr = stdout?.screen;
    if (!scr) return null;
    const cr = row ?? await cursorRow();
    if (cr == null) return null;
    const hit = screenHit(scr.snapshot(), cr, x, y);
    return hit ? { ...hit, cursorRow: cr } : null;
  }
  /** The target label at the right end of the composer's first row while attached (render.js Composer), or ''. */
  function composerTail() { return composerTarget(SN.current.slotTarget || null, cols).replace(/ · $/, ''); }
  function onMouse(e) {
    if (!MO.current.on) return;
    if (e.action === 'wheel') { MO.current.chain = MO.current.chain.then(() => wheelEvent(e)).catch(() => {}); return; }
    if (e.button !== 'left') return;
    if (e.action !== 'press' && e.action !== 'drag' && e.action !== 'release') return;
    MO.current.chain = MO.current.chain.then(() => mouseEvent(e)).catch(() => {}); // in order: a drag never overtakes its press
  }
  async function mouseEvent(e) {
    const M = MO.current;
    if (R.current.closed || R.current.sleep) return;
    if (M.view) return viewMouse(e, M.view); // the scroll view owns every click while it is up
    if (e.action === 'release') { M.drag = null; if (M.sel) { const sel = M.sel; M.sel = null; await copyTranscript(sel); return; } copySelection(); return; }
    if (e.action === 'drag') {
      if (M.sel) { // a transcript drag: copied on release (selectCopy.js)
        if (M.sel.cursorRow != null && canView()) { // with a view: the rest of the drag happens there, highlighted live
          const st = M.sel; M.sel = null;
          const v = viewOpen('drag', st.cursorRow);
          if (!v) return;
          v.sel = { a: viewPoint(v, st.start.x, st.start.y), b: viewPoint(v, e.x, e.y) };
          viewPaint();
          return;
        }
        M.sel.end = { x: e.x, y: e.y }; return;
      }
      if (!M.drag) return;
      const hit = await locate(e.x, e.y, M.drag.cursorRow);
      const idx = hit?.inFrame ? composerIndexAt(hit.frameLines, hit.frameRow, e.x, B.current, composerTail()) : null;
      if (idx != null) edit({ type: 'select', anchor: M.drag.anchor, cursor: idx });
      return;
    }
    // a modal card (PIN, sign-in, secure connect) takes keys only: a click never answers it
    if (SU.current.isOpen() || LI.current.isOpen() || CN.current.isOpen()) return;
    const hit = await locate(e.x, e.y);
    if (!hit) return;
    const now = Date.now();
    const idx = hit.inFrame ? composerIndexAt(hit.frameLines, hit.frameRow, e.x, B.current, composerTail()) : null;
    if (idx != null) {
      const same = M.last && now - M.last.at < DOUBLE_MS && M.last.x === e.x && M.last.y === e.y;
      const n = same ? M.last.n + 1 : 1;
      M.last = n >= 3 ? null : { at: now, x: e.x, y: e.y, n };
      if (n === 2) { const w = wordAt(B.current.text, idx); edit({ type: 'select', anchor: w.from, cursor: w.to }); copySelection(); return; }
      if (n >= 3) { const l = lineAt(B.current.text, idx); edit({ type: 'select', anchor: l.from, cursor: l.to }); copySelection(); return; }
      edit({ type: 'place', index: idx }); K.current.composerClicked = true;
      M.drag = { anchor: B.current.cursor, cursorRow: hit.cursorRow ?? null };
      return;
    }
    M.last = null;
    const what = classifyClick(hit);
    if (!what) { // QUOXON select to copy: a press on any other text starts a transcript selection
      const snap = !mouseScreen && hit.cursorRow != null ? stdout?.screen?.snapshot?.() : null;
      M.sel = { start: { x: e.x, y: e.y }, end: null, cursorRow: hit.cursorRow ?? null, snap };
      return;
    }
    if (what.kind === 'sender') {
      if (!what.slot) return say(`${what.who} has no reply address (it did not send from a slot), so there is nothing to /say to.`, 'warn');
      const draft = B.current.text;
      const body = draft.startsWith('/say ') ? draft.replace(/^\/say\s+\S*\s?/, '') : draft;
      edit({ type: 'set', text: `/say ${what.slot} ${body}`, keepPastes: true });
      return;
    }
    if (what.kind === 'key') {
      if (B.current.text) return say('Your draft is not empty, so a click does not answer. Clear it, or press the key.', 'warn');
      if (what.source === 'approval') { handleEvents([{ type: 'text', text: what.key }], now, false); return; }
      if (!askOpen()) return;
      if (what.key === 'run' || (what.key === 'y' && runAskOpen())) return say('A click never runs a command. Press y or type run.', 'warn');
      handleEvents([{ type: 'text', text: what.key }, { type: 'key', name: 'enter' }], now, false);
    }
    return undefined;
  }

  /**
   * TUI-INPUT: a single y, n or c answers the open y/N/c ask (the "Reattach to slot X?" card and friends) exactly as
   * typing it and Enter does, and never reaches the composer. Only while the composer is empty and was not clicked;
   * a draft in progress keeps its keys (same rule as approval cards). Returns true when the key was consumed.
   */
  function askKey(ch, now) {
    if (!ch || ch.length !== 1 || !/^[ync]$/i.test(ch)) return false;
    const k = K.current;
    if (B.current.text || k.composerClicked || R.current.sleep) return false;
    if (k.walkEndAt && now - k.walkEndAt < ASK_ECHO_MS && !askOpen() && !R.current.pendingWalk) { // a walk card just closed: a late y/n/c is its answer arriving after the walk, never a chat message
      B.current = { ...initialBuffer(), text: ch, cursor: 1 };
      k.askEcho = { ch, at: now }; clearTimeout(k.askEchoTimer);
      k.askEchoTimer = setTimeout(() => { endAskEcho(); bump(n => n + 1); }, ASK_ECHO_MS + 50); k.askEchoTimer.unref?.();
      bump(n => n + 1); return true;
    }
    if (!askOpen() || R.current.pendingWalk || R.current.denyReason || R.current.delConfirm || HW.current.active?.()) return false;
    { const ra = runAskOpen() ? SC.current.runAsk : null; // RUN-KEYSTROKE (FND_01M7DX81SH5596F20SQYNZ8K6Q): every run card takes only a fresh press, the approval-card rule (armed, no repeat, not the held key)
      if (ra && !approvalKeyAllowed({ now, shownAt: ra.at ?? 0, lastKeyAt: k.lastKeyAt, heldKey: ra.heldKey, ch })) { if (ra.heldKey && ch !== ra.heldKey) ra.heldKey = null; say(`That key was not taken as an answer to ${ra.who}'s run request (it came too soon or was a held key). Press y again to run it.`, 'warn'); bump(n => n + 1); return true; }
      if (ra) { ra.heldKey = null; R.current.composerAt = now; } }
    if (/c/i.test(ch) && (S.current.turn || noAiNow())) { say('Quox is busy or off; c chats about this question once it can. y or n answers it now.', 'dim'); return true; }
    B.current = { ...initialBuffer(), text: ch, cursor: 1 };
    onEnter(now);
    // The answer is already given. The key stays on screen for ASK_ECHO_MS as its echo; an Enter in that window is the
    // old "type y, press Enter" habit and is swallowed, and ANY other key wipes the echo first (so "n" + "/help" is never "n/help").
    B.current = { ...initialBuffer(), text: ch, cursor: 1 };
    k.askEcho = { ch, at: now };
    clearTimeout(k.askEchoTimer);
    k.askEchoTimer = setTimeout(() => { endAskEcho(); bump(n => n + 1); }, ASK_ECHO_MS + 50);
    k.askEchoTimer.unref?.();
    bump(n => n + 1);
    return true;
  }
  /**
   * QUOXON RUN-REQUEST (transcript review 2026-11-11, HIGH): ? on an open run card shows its whole why (and ? again
   * folds it). One key, like y/n: the composer must be empty and not clicked, and an Enter right after it is swallowed
   * (the echo), so the "type it, press Enter" habit never answers the card "no".
   */
  function runExpandKey(ch, now) {
    if (ch !== '?' || !runAskOpen()) return false;
    const k = K.current;
    if (B.current.text || k.composerClicked || R.current.sleep || R.current.pendingWalk || R.current.denyReason || R.current.delConfirm) return false;
    runExpand();
    B.current = { ...initialBuffer(), text: ch, cursor: 1 };
    k.askEcho = { ch, at: now };
    clearTimeout(k.askEchoTimer);
    k.askEchoTimer = setTimeout(() => { endAskEcho(); bump(n => n + 1); }, ASK_ECHO_MS + 50);
    k.askEchoTimer.unref?.();
    bump(n => n + 1);
    return true;
  }
  function runExpand() {
    const ra = SC.current.runAsk; if (!ra?.askId) return;
    ra.full = !ra.full;
    dispatch({ type: 'slotmsg.expand', askId: ra.askId, full: ra.full });
    bump(n => n + 1);
  }
  function endAskEcho() {
    const k = K.current; const ae = k.askEcho;
    k.askEcho = null; clearTimeout(k.askEchoTimer);
    if (ae && B.current.text === ae.ch) B.current = initialBuffer();
  }

  function approvalKey(name, text, now) {
    const card = headCard(S.current);
    if (!card) return false;
    syncGuard(); // quox#1492: a card just out from behind a question is armed from now, never from when it first arrived
    const ch = text || '';
    const k = K.current;
    const g = k.guard;
    // quox#1492: a destructive or high-risk card is never approved on a step-up token left live by an earlier PIN (the
    // /authenticate window, or the last approval): the PIN card opens for THIS item, and its token is used once.
    const strict = strictCard(card);
    if (R.current.denyReason && Date.now() - R.current.denyReason.at < 120000) return false; // typing the deny reason: y/n are text
    if (R.current.delConfirm) return false; // typing the name to delete: every key is text
    if (B.current.text && !k.cardFocus) { k.confirm = false; return false; } // a draft in progress: the key is text (Tab focuses the card, draft kept)
    const armedAt = Math.max(card.displayedAt ?? card.shownAt ?? 0, g?.since ?? 0);
    const ok = () => approvalKeyAllowed({ now, shownAt: armedAt, lastKeyAt: k.lastKeyAt, heldKey: g?.heldKey, ch });
    if (k.confirm) { // second press of a two-press grant
      k.confirm = false;
      if (ch.toLowerCase() === 'y' && ok()) { answer(card, 'approve', { strict }); return true; }
      bump(n => n + 1);
      return true; // any other key cancels
    }
    const key = ch.toLowerCase();
    if (signedOutRef.current) { if (key === 'y' && ok()) { echoCmd('/login'); command('/login'); } return key === 'y' || key === 'n' || key === 'c'; } // signed out: the card is read-only, y signs in
    const burst = batchFor(queueOf(S.current), card, { hold: cardHides }); // APPROVAL-BURST: y and n apply to the whole batch, p walks it
    if (burst && (key === 'y' || key === 'n' || key === 'p')) {
      if (!ok()) return true;
      if (key === 'p') walkBatch(burst); else answerBatch(burst, key === 'y' ? 'approve' : 'reject');
      return true;
    }
    if (key === 'c' && !S.current.turn && !noAiNow()) { // y/N/c: chat about the approval first; the card stays
      if (!ok()) return true;
      const what = card.what || [card.tool, card.target].filter(Boolean).join(' ') || 'this approval';
      const msg = `Tell me more about: approve ${what}, before I decide`;
      touchSeen(); dispatch({ type: 'user', text: msg }); runTurn(msg); bump(n => n + 1); return true;
    }
    const hid = approvalHidden(card, { room: cardRoom(), cols }); // quox#2263: a card hiding part of its command takes v first, and y only after it
    if (key === 'v' && hid.hidden) { if (!ok()) return true; showFullCommand(card); return true; }
    if (key === 'y' && hid.hidden && !card.fullSeen) {
      if (!ok()) return true;
      say(`Part of this command is not on the card (${hiddenWords(hid)}). Press v to see all of it before you approve.`, 'warn'); bump(n => n + 1); return true;
    }
    if (key === 'y' && hid.hidden && card.fullUnknown) { // the whole command is not knowable here: never approvable by a key
      if (!ok()) return true;
      say('Quox does not have the whole command, so it cannot be approved here. Press n to deny it.', 'warn'); bump(n => n + 1); return true;
    }
    if (key !== 'y' && key !== 'n') return false; // ordinary typing: the composer keeps it
    if (!ok()) return true; // too early / key repeat: swallowed, never answered
    if (key === 'n' && k.cardFocus) { k.cardFocus = false; answer(card, 'reject'); return true; } // focused over a draft: the composer holds the draft, so no reason prompt
    if (key === 'n') { // ask why in one line; Enter skips, Esc backs out. The card stays until the answer is sent.
      R.current.denyReason = { card, at: Date.now() }; say('Reason? (Enter to skip)', 'warn'); bump(n => n + 1); return true;
    }
    if (card.destructive) { startDelConfirm(card.destructive, () => answer(card, 'approve', { strict })); return true; } // a delete is never one key
    if (card.privileged || card.undescribable) { k.confirm = true; bump(n => n + 1); return true; }
    answer(card, 'approve', { strict });
    return true;
  }

  /** quox#2263: rows the approval card may take before it hides command lines (the composer and status keep ~10). */
  function cardRoom() { return Math.max(12, (termRows(stdout) ?? 40) - 10); }
  /** quox#2263: true for a card that would hide part of its command and has not shown all of it (kept out of any batch). */
  function cardHides(c) { return (!c.fullSeen || c.fullUnknown) && approvalHidden(c, { room: cardRoom(), cols }).hidden; } // a card Quox cannot show whole never joins a batch
  /** quox#2263: v on a card that hides part of its command prints all of it (the item re-read when the card holds only a cut summary), then y is allowed. */
  async function showFullCommand(card) {
    // quox#2263 follow-up: only a text known whole is "the full command"; a cut one (truncated) sends v back to the item
    const whole = (f) => (f?.command?.text && !f.command.truncated && !isCutText(f.command.text) ? f.command.text : null);
    let text = whole(card.facts); let cutText = card.facts?.command?.text || null;
    if (!text && card.inboxItemId && api.inboxItem) { try { const f = approvalFacts(await api.inboxItem(card.inboxItemId)); text = whole(f); cutText = cutText || f.command?.text || null; } catch { text = null; } }
    const on = [card.tool, card.target && !/(?:…|\[truncated\])\s*$/.test(card.target) ? `on ${card.target}` : null].filter(Boolean).join(' ');
    if (text) { say(`The full command${on ? ` (${on})` : ''}, ${text.split('\n').length} lines:`, 'warn'); say(text); }
    else { say('Quox has only a cut-off summary of this command: the server stored it that way. This is everything on the item:', 'warn'); say([card.what, card.target, cutText].filter(Boolean).join('\n') || '(nothing)'); say(`Deny it if that is not enough${card.url ? `, or read it at ${card.url}` : ''}.`, 'warn'); }
    card.fullSeen = true; card.fullUnknown = !text; bump(n => n + 1);
  }
  const rosterOn = () => { const ro = R.current.roster; return ro.on && ro.rows.length > 0 && rosterView({ rows: ro.rows, cols, termRows: termRows(stdout) ?? 40 }).mode === 'full'; };
  function focusRoster() { const ro = R.current.roster; ro.focus = true; ro.sel = Math.min(ro.sel, Math.min(ro.rows.length, MAX_ROSTER) - 1); ro.peek = false; ro.confirm = null; bump(n => n + 1); }
  function leaveRoster() { const ro = R.current.roster; ro.focus = false; ro.peek = false; ro.confirm = null; bump(n => n + 1); }
  /** Keys while the roster has focus. Returns true when consumed. */
  function rosterKey(name, text) {
    const ro = R.current.roster;
    const visible = Math.min(ro.rows.length, MAX_ROSTER);
    if (!visible) { leaveRoster(); return false; }
    if (ro.confirm) { // any key answers; only y stops
      const row = ro.confirm; ro.confirm = null;
      if (text === 'y') stopRow(row); else { say('Stop cancelled.'); bump(n => n + 1); }
      return true;
    }
    if (name === 'up') { ro.sel = Math.max(0, ro.sel - 1); ro.peek = false; bump(n => n + 1); return true; }
    if (name === 'down') { ro.sel = Math.min(visible - 1, ro.sel + 1); ro.peek = false; bump(n => n + 1); return true; }
    if (name === 'enter') { ro.peek = !ro.peek; bump(n => n + 1); if (ro.peek && ro.rows[ro.sel]?.kind === 'workflow') command(`/workflow ${ro.rows[ro.sel].id}`); return true; }
    if (name === 'escape') { if (ro.peek) { ro.peek = false; bump(n => n + 1); } else leaveRoster(); return true; }
    if (text === 's') { ro.confirm = ro.rows[ro.sel]; ro.peek = false; bump(n => n + 1); return true; }
    if (text) { leaveRoster(); return false; } // ordinary typing goes to the draft
    return true; // other keys are swallowed while focused
  }
  async function stopRow(row) {
    const ro = R.current.roster;
    if (!api.stopRow) return say('Stop not available on this server.', 'warn');
    const r = await api.stopRow(row);
    if (r.unavailable) return say(`Stop not available for ${row.kind} "${whole(row.name)}": no governed stop route exists.`, 'warn');
    say(r.message, r.ok ? undefined : 'warn');
    if (r.ok) { refreshRoster(); }
    return ro;
  }

  /** COMPOSER-EDIT: cells the draft has per row (the composer box is `cols` wide, less the "› " prompt). */
  /** QUOXON-HISTORY-UP: still on the entry Up recalled (unedited): Up/Down jump whole entries, not rows of a long recalled message. */
  function browsingHistory() { return R.current.histIdx >= 0 && B.current.text === R.current.histText; }
  /** QUOXON-HISTORY-UP: Ctrl+R reverse search. The composer shows "(reverse-i-search) q: match"; Enter accepts, Esc cancels, Ctrl+R again = next older. */
  function rsShow() {
    const rs = R.current.rs; const hist = R.current.history; const q = rs.q.toLowerCase(); let n = rs.skip; rs.hit = null;
    for (let i = hist.length - 1; i >= 0; i--) if (hist[i].toLowerCase().includes(q) && n-- === 0) { rs.hit = hist[i]; break; }
    B.current = bufferReducer(initialBuffer(), { type: 'set', text: `(reverse-i-search) ${rs.q}: ${rs.hit == null ? '' : rs.hit.replace(/\s*\n\s*/g, ' ')}` }); bump(n2 => n2 + 1);
  }
  function rsEvent(e) {
    const rs = R.current.rs;
    if (e.type === 'key') {
      if (e.name === 'escape' || e.name === 'ctrl-c') { B.current = rs.saved; R.current.rs = null; bump(n => n + 1); return; }
      if (e.name === 'enter') { const hit = rs.hit; B.current = rs.saved; R.current.rs = null; if (hit != null) { R.current.histIdx = -1; edit({ type: 'set', text: hit }); } else bump(n => n + 1); return; }
      if (e.name === 'ctrl-r') { rs.skip++; return rsShow(); }
      if (e.name === 'backspace') { rs.q = rs.q.slice(0, -1); rs.skip = 0; return rsShow(); }
      return;
    }
    if (e.type === 'text' || e.type === 'paste') { rs.q += e.text.replace(/\s+/g, ' '); rs.skip = 0; rsShow(); }
  }
  function composerWidth() { return Math.max(1, cols - 2); }
  /** QUOXON select to copy: the screen rows y1..y2 as they were at the press (frozen, so a repaint never moves them). */
  async function selectionRows(sel, y1, y2) {
    const out = [];
    for (let y = y1; y <= y2 && out.length < 2000; y++) {
      if (sel.snap && sel.cursorRow != null) {
        const idx = sel.snap.rows.length - (sel.cursorRow - y);
        out.push(y < sel.cursorRow && idx >= 0 && idx < sel.snap.rows.length ? sel.snap.rows[idx] : '');
      } else out.push((await locate(1, y, sel.cursorRow))?.text ?? '');
    }
    return out;
  }
  /** A drag over the transcript, released: the logical text to the clipboard (OSC 52) and "Copied N characters". */
  async function copyTranscript(sel) {
    const { start, end } = sel;
    if (!end || (end.x === start.x && end.y === start.y)) return; // a click, not a drag
    const y1 = Math.min(start.y, end.y);
    const rows = await selectionRows(sel, y1, Math.max(start.y, end.y));
    const text = logicalCopy(rows, { row: start.y - y1, col: start.x }, { row: end.y - y1, col: end.x }, { cols, sources: copySources([...S.current.history, ...S.current.blocks], S.current.answers) });
    if (!text) return;
    if (!stdout?.isTTY) return; // nothing was copied, so nothing is claimed
    try { stdout.write(osc52(text)); } catch { return; /* closed */ }
    toast(copiedNote(text), COPY_TOAST_MS);
  }
  // ---- QUOXON scroll view (scrollView.js): the wheel scrolls Quox's own transcript view; drags highlight live ----
  /** The view needs the real Ink stdout (hold/release/direct), the screen mirror and a known height. */
  function canView() { return Boolean(stdout?.isTTY && typeof stdout.hold === 'function' && stdout.screen && termRows(stdout)); }
  /** Open the view with the transcript exactly as on screen: its last row on `anchor - 1` (the cursor row's line above). */
  function viewOpen(mode, anchor) {
    const height = termRows(stdout);
    const snap = stdout.screen.snapshot({ cells: true });
    if (!stdout.hold()) return null;
    stdout.direct(ALT_ON);
    MO.current.view = { mode, anchor: Math.max(1, Math.min(anchor, height)), offset: 0, rows: snap.cellRows, plain: snap.rows, height, width: stdout.columns || cols, sel: null, toast: null, alerts: viewAlerts(), items0: S.current.history.length };
    return MO.current.view;
  }
  /** What must never be missed while scrolled back: approvals waiting and the open run request. */
  function viewAlerts() {
    const st = S.current;
    return { approvals: waitingTally().approvals || 0 /* AS-24: the one tally */, runId: runAskOpen() ? SC.current.runAsk.askId || 'run' : null };
  }
  /** Back to the live window: the terminal restores the main screen exactly, then Ink's held writes go out in order. */
  function viewClose() {
    const v = MO.current.view;
    if (!v) return;
    MO.current.view = null;
    try { stdout.direct(ALT_OFF); } catch { /* closed */ }
    stdout.release();
    if (v.copied) toast(v.copied, COPY_TOAST_MS); // owner 20:02: a copy made in the view is said on the live screen too
  }
  function viewPaint() {
    const v = MO.current.view;
    if (!v) return;
    if (termRows(stdout) !== v.height || (stdout.columns || cols) !== v.width) { viewClose(); return; } // resized: the live window redraws itself
    const al = viewAlerts();
    const footer = v.mode === 'scroll' ? footerText({ offset: v.offset, waiting: stdout.heldCount() > 0, toast: v.toast, approvals: al.approvals, runs: al.runId ? 1 : 0, newItems: Math.max(0, S.current.history.length - v.items0) }) : null;
    stdout.direct(paintView({ rows: v.rows, height: v.height, width: v.width, anchor: v.anchor, offset: v.offset, sel: v.sel, footer }));
  }
  /** Screen cell (x, y) -> { idx, col } in the view; outside the rows it clamps to the nearest end. */
  function viewPoint(v, x, y) {
    const total = v.rows.length;
    const idx = viewIndex(y, { total, offset: v.offset, anchor: v.anchor });
    if (idx != null) return { idx, col: x };
    if (y >= v.anchor) return { idx: Math.max(0, total - v.offset - 1), col: v.width };
    return { idx: Math.max(0, total - v.offset - (v.anchor - 1)), col: 1 };
  }
  async function wheelEvent(e) {
    if (R.current.closed || R.current.sleep || R.current.saver || !canView()) return;
    if (e.button !== 'up' && e.button !== 'down') return;
    let v = MO.current.view;
    if (!v) {
      if (e.button !== 'up' || MO.current.drag || MO.current.sel) return; // already at the live bottom
      const cr = await cursorRow();
      if (cr == null || MO.current.view) return;
      v = viewOpen('scroll', cr);
      if (!v) return;
    }
    v.mode = 'scroll';
    v.anchor = v.height; // owner 2026-11-28: scrolled back, the transcript fills every row above the footer; anchored on a mid-screen cursor row (a live frame that shrank) the rows below it were a dead gap
    v.offset = clampOffset(v.offset + (e.button === 'up' ? WHEEL_STEP : -WHEEL_STEP), { total: v.rows.length, anchor: v.anchor });
    v.toast = null;
    if (v.offset === 0 && !v.sel) { viewClose(); return; } // back at the bottom (or nothing to scroll): the live window
    viewPaint();
  }
  async function viewMouse(e, v) {
    if (e.action === 'press') {
      if (v.mode === 'scroll' && e.y >= v.height) { viewClose(); return; } // a click on the footer goes back
      v.sel = { a: viewPoint(v, e.x, e.y), b: null }; v.toast = null;
      viewPaint();
      return;
    }
    if (e.action === 'drag') {
      if (!v.sel) return;
      if (v.mode === 'scroll' && e.y <= 1) v.offset = clampOffset(v.offset + 1, { total: v.rows.length, anchor: v.anchor }); // drag at the top edge scrolls up
      v.sel.b = viewPoint(v, e.x, e.y);
      viewPaint();
      return;
    }
    if (e.action !== 'release') return;
    const sel = v.sel; v.sel = null;
    const text = sel?.b ? logicalCopy(v.plain, { row: sel.a.idx, col: sel.a.col }, { row: sel.b.idx, col: sel.b.col }, { cols: v.width, sources: copySources([...S.current.history, ...S.current.blocks], S.current.answers) }) : '';
    if (text) { try { stdout.direct(osc52(text)); } catch { /* closed */ } }
    if (text) v.copied = copiedNote(text);
    if (v.mode === 'drag') { viewClose(); return; } // started on the live screen: straight back to it (viewClose says the copy)
    if (text) v.toast = v.copied;
    viewPaint();
  }
  /** A key while the view is up: Esc goes back; PgUp/PgDn and the arrows scroll; any other key goes back and is typed. */
  function viewKey(e) {
    const v = MO.current.view;
    const name = e.type === 'key' ? e.name : null;
    if (name === 'escape') { viewClose(); return true; }
    const step = { pageup: v.height - 2, pagedown: -(v.height - 2), up: 1, down: -1 }[name];
    if (step && v.mode === 'scroll' && !v.sel) {
      v.offset = clampOffset(v.offset + step, { total: v.rows.length, anchor: v.anchor });
      if (v.offset === 0) viewClose(); else viewPaint();
      return true;
    }
    viewClose();
    return false;
  }
  /** How long "Copied N characters" stays on the live screen. */
  const COPY_TOAST_MS = 4000;
  /** A short note in the status line's hint slot that clears itself. */
  function toast(text, ms = 2500) {
    const M = MO.current;
    clearTimeout(M.toast?.timer);
    M.toast = { text, timer: setTimeout(() => { if (MO.current.toast?.text === text) { MO.current.toast = null; bump(n => n + 1); } }, ms) };
    bump(n => n + 1);
  }
  /** COMPOSER-EDIT: copy the composer selection to the clipboard with OSC 52 (works over SSH; needs a terminal that allows it). */
  function copySelection() {
    const t = selectedText(B.current);
    if (!t || !stdout?.isTTY) return;
    try { stdout.write(osc52(t)); } catch { /* closed */ }
  }
  function onKey(e, now) {
    const s = S.current;
    const busy = Boolean(s.turn);
    const name = e.name;
    if (name === 'ctrl-c') {
      if (R.current.bang) { R.current.bang.run.kill(); return; } // QUOXON-FW8: stops the running ! command, never quits
      if (B.current.text) { edit({ type: 'clear' }); return; }
      if (busy) { interrupt(); return; }
      if (K.current.ctrlC) { if (!runsLeaveArmed('exit')) { K.current.ctrlC = 0; return undefined; } return exit(); }
      K.current.ctrlC = 1; say('Press Ctrl+C again to quit.');
      clearTimeout(R.current.ctrlCTimer);
      R.current.ctrlCTimer = setTimeout(() => { K.current.ctrlC = 0; }, 1500);
      return;
    }
    if (name === 'ctrl-d') { if (!B.current.text && runsLeaveArmed('exit')) exit(); return; }
    if (LC.current.focused() && !s.approvals.length && !B.current.text && LC.current.key(name, e.text)) return; // QLOOP-LIVE: keys of a focused loop card
    if (R.current.roster.focus && !s.approvals.length && rosterKey(name)) return;
    // quick reply (owner 2026-10-15): Tab in an EMPTY composer pre-fills "/say <last sender> " (before the palette, which owns Tab otherwise)
    if (name === 'tab' && !B.current.text && R.current.lastSender && !headCard(s)) { edit({ type: 'set', text: `/say ${R.current.lastSender.toLowerCase()} ` }); return; }
    if (!headCard(s) && PL.current.onKey(name)) { bump(n => n + 1); return; } // gate on the card actually SHOWN: an approval put away with Tab (or still queued) must not swallow Tab/Up/Down while the palette is on screen
    if (name === 'escape') {
      if (selection(B.current)) { edit({ type: 'place', index: B.current.cursor }); return; } // COMPOSER-EDIT: Esc drops a selection, nothing else
      if (flyActive()) { R.current.fly = null; bump(n => n + 1); return; } // Esc ends the dragon's pass
      if (OC.current.focused() && !B.current.text) { OC.current.blur(); say('Main conversation. Ctrl+] goes back to OCULUS.', 'dim'); return; } // AS-13: Esc leaves the OCULUS lane
      if (busy) { interrupt(); return; }
      if (R.current.askArmed) { R.current.askArmed = false; R.current.dragonTalk = null; say('Dragon ask cancelled.', 'dim'); return; }
      if (HW.current.cancel()) return; // CUSTOM-HATS: Esc ends the hat walk, nothing sent
      if (RW.current.walk.cancel()) return; // ROWS: Esc ends the row walk, nothing saved
      if (R.current.limitedAsk && !B.current.text) { R.current.limitedAsk = null; R.current.limitedDismissed = true; dispatch({ type: 'notify', patch: { providerLines: R.current.limitedBase || [] } }); return; } // Esc says no to the switch offer
      if (R.current.pendingWalk) { walkEnd('Esc'); K.current.lastEscAt = now; return; } // WALK-FIXES: Esc leaves the walkthrough with a summary; the draft stays
      if (now - K.current.lastEscAt < ESC_ESC_MS && B.current.text) {
        if (looksLikeKey(B.current.text)) { edit({ type: 'clear' }); say('Draft cleared. It looked like a key, so it was not kept.'); }
        else { remember(B.current.text); edit({ type: 'clear' }); say('Draft cleared (Up recalls it).'); }
      }
      K.current.lastEscAt = now; return;
    }
    switch (name) {
      case 'enter': return onEnter(now);
      case 'shift-enter': case 'newline': return edit({ type: 'newline' });
      case 'tab':
        if (busy && B.current.text.trim()) { const t = sanitizeForSend(B.current); if (!t.ok || looksLikeKey(t.text)) return onEnter(now); dispatch({ type: 'queue.add', text: t.text.trim() }); B.current = initialBuffer(); bump(n => n + 1); }
        return;
      case 'backspace': return edit({ type: 'backspace' });
      case 'delete': return edit({ type: 'delete' });
      case 'delete-word': return edit({ type: 'deleteWordBack' });
      case 'kill-line': return edit({ type: 'killLineBack' });
      case 'home': { // Ctrl+A stays line-start; a second Ctrl+A within 600 ms selects the whole draft (and copies it)
        if (e.via === 'ctrl-a') {
          const k = K.current;
          if (k.ctrlA && now - k.ctrlA.at < 600 && k.ctrlA.text === B.current.text && B.current.text) { k.ctrlA = 0; edit({ type: 'selectAll' }); copySelection(); return; }
          k.ctrlA = { at: now, text: B.current.text };
        }
        return edit({ type: 'home' });
      }
      case 'left': case 'right': case 'end': return edit({ type: name });
      case 'word-left': case 'word-right': return edit({ type: name === 'word-left' ? 'wordLeft' : 'wordRight' });
      case 'kill-line-forward': return edit({ type: 'killLineForward' }); // Ctrl+K
      case 'delete-word-forward': return edit({ type: 'deleteWordForward' }); // Alt+D, Ctrl+Delete
      case 'select-left': case 'select-right': case 'select-up': case 'select-down': case 'select-home': case 'select-end':
      case 'select-word-left': case 'select-word-right': { // COMPOSER-EDIT: Shift selection, copied to the clipboard (OSC 52)
        const move = { 'select-word-left': 'wordLeft', 'select-word-right': 'wordRight' }[name] || name.slice(7);
        edit({ type: 'extend', move, width: composerWidth() });
        copySelection();
        return;
      }
      case 'undo': return edit({ type: 'undo' });
      case 'redo': return edit({ type: 'redo' });
      case 'up': {
        if (B.current.text === '' && s.pending.length) { const last = s.pending[s.pending.length - 1]; dispatch({ type: 'queue.pop' }); edit({ type: 'set', text: last.text }); return; }
        if (browsingHistory() || atVisualEdge(B.current, 'up', composerWidth())) { // COMPOSER-EDIT: Up walks wrapped rows first, history from the top row
          const hist = R.current.history;
          if (B.current.text === '' || R.current.histIdx >= 0) {
            const i = R.current.histIdx < 0 ? hist.length - 1 : Math.max(0, R.current.histIdx - 1);
            if (hist[i] !== undefined) { R.current.histIdx = i; R.current.histText = hist[i]; edit({ type: 'set', text: hist[i] }); }
          }
          return;
        }
        return edit({ type: 'up', width: composerWidth() });
      }
      case 'down': {
        if (B.current.text === '' && R.current.histIdx < 0 && !s.approvals.length && LC.current.anyRunning() && !LC.current.focused()) { LC.current.focus(); return; } // QLOOP-LIVE: Down on an empty composer reaches the newest running card (its hint line says so)
        if (B.current.text === '' && R.current.histIdx < 0 && rosterOn()) { focusRoster(); return; }
        if ((browsingHistory() || atVisualEdge(B.current, 'down', composerWidth())) && R.current.histIdx >= 0) {
          const i = R.current.histIdx + 1;
          if (i >= R.current.history.length) { R.current.histIdx = -1; edit({ type: 'clear' }); } else { R.current.histIdx = i; R.current.histText = R.current.history[i]; edit({ type: 'set', text: R.current.history[i] }); }
          return;
        }
        return edit({ type: 'down', width: composerWidth() });
      }
      case 'ctrl-g': {
        if (isWebPty(env)) { say(SHELL_REFUSED, 'warn'); return; } // QUOXON web PTY: no external editor
        const full = sanitizeForSend({ ...B.current }).text ?? B.current.text;
        mouseTerm(false); // the editor gets a plain terminal (QUOXON-MOUSE), and tracking comes back after
        if (isRawModeSupported) setRawMode(false);
        const out = editor(full);
        if (isRawModeSupported) setRawMode(true);
        mouseTerm(MO.current.on);
        if (out !== null && out !== undefined) edit({ type: 'set', text: out });
        return;
      }
      case 'ctrl-s': {
        if (B.current.text) { R.current.stash.push(B.current.text); edit({ type: 'clear' }); say('Draft stashed. Ctrl+S on an empty composer restores it.'); }
        else if (R.current.stash.length) edit({ type: 'set', text: R.current.stash.pop() });
        return;
      }
      default:
    }
  }

  const onData = React.useRef(null);
  const handleEvents = (events, now, burst) => {
    for (const e of events) {
      if (e.type === 'focus') { SND.current.focus(e.focused); R.current.blurredAt = e.focused ? null : now; continue; } // CSI I / CSI O, never a key; focus out idles the window (quox#1606)
      if (e.type === 'cursor') { MO.current.onCursor?.(e.row); continue; } // the answer to a click's DSR, never a key
      if (R.current.saver && (e.type === 'key' || e.type === 'text' || e.type === 'paste' || e.type === 'mouse')) { // DRAGONS /screensaver: any key (Ctrl+C too) or click ends it and is not typed; it never quits the app
        if (e.type !== 'mouse' || e.action === 'press') saverEnd('key');
        K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue;
      }
      if (e.type === 'mouse') { onMouse(e); continue; } // QUOXON-MOUSE: never text, never a key
      if (MO.current.view && (e.type === 'key' || e.type === 'text' || e.type === 'paste') && viewKey(e)) continue; // QUOXON scroll view
      if (K.current.askEcho) { // TUI-INPUT: see askKey
        const stale = now - K.current.askEcho.at > ASK_ECHO_MS;
        const enter = e.type === 'key' && e.name === 'enter';
        endAskEcho();
        if (enter && !stale) { bump(n => n + 1); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // swallowed: no empty or stray message
      }
      if (AR.current.timer && e.type === 'key') { // the countdown owns two keys: Esc stays on this version, Enter restarts now; anything else is typing (a draft holds the restart)
        if (e.name === 'escape') { stopCountdown(); cdLog('cancelled'); AR.current.cancelledId = AR.current.newId; say("Restart cancelled. /restart when you're ready.", 'accent'); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
        if (e.name === 'enter' && autoIdle()) { stopCountdown(); cdLog('restart-now'); doRestart(); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      }
      if (e.type === 'key' && e.name === 'enter' && !AR.current.timer && !AR.current.waiting && ((AR.current.quietId && AR.current.quietId === AR.current.newId) || (AR.current.readHeldId && AR.current.readHeldId === AR.current.newId && AR.current.newId !== AR.current.cancelledId && reading())) && autoIdle()) { cdLog('restart-now'); autoFire(); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // the quiet line's Enter: waits for collector /health like the countdown does
      if (R.current.sleep) { // the sleep screen eats the waking key (nothing is lost), except "/": slash commands always work asleep
        if (e.type === 'key' && e.name === 'ctrl-c') { if (runsLeaveArmed('exit')) exit(); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
        if (R.current.sleep.wakeAt != null) { /* already waking: later keys are typed as normal, so "/back" typed in one go is not cut short */ }
        else {
          wakeDragon();
          if (e.type === 'text' && e.text === '/') edit({ type: 'insert', text: '/' });
          else if (e.type === 'text') R.current.wokeSwallowed = { at: now };
          K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue;
        }
      }
      if (SU.current.isOpen()) { SU.current.onEvent(e); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // the PIN card takes every key: nothing reaches the composer, history or undo
      if (LI.current.isOpen()) { LI.current.onEvent(e); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // the sign-in card takes every key
      if (CN.current.isOpen()) { CN.current.onEvent(e); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // the secure card takes every key
      if (PK.current.isOpen() && !S.current.approvals.length && PK.current.onEvent(e) !== false) { K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // /resume, /config (typing closes it and falls through)
      if (R.current.rs && (e.type === 'key' || e.type === 'text' || e.type === 'paste')) { rsEvent(e); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      if (e.type === 'key' && e.name === 'ctrl-r' && !headCard(S.current) && R.current.history.length) { R.current.rs = { saved: B.current, q: '', skip: 0, hit: null }; rsShow(); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      if (e.type === 'key' && e.name === 'ctrl-]' && OC.current.isOpen() && !DK.current.focused()) { // AS-13: Ctrl+] main -> OCULUS lane -> extension panels
        if (!OC.current.focused()) { OC.current.focus(); say('OCULUS lane: plain text goes to OCULUS. Ctrl+] or Esc returns to the main conversation.', 'dim'); }
        else { OC.current.blur(); if (!DK.current.cycle()) say('Main conversation. Ctrl+] goes back to OCULUS.', 'dim'); }
        K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue;
      }
      if (e.type === 'key' && e.name === 'ctrl-]') { // EXT panels: Ctrl+] cycles focus through them
        if (!DK.current.cycle()) say(DK.current.armed() ? 'No extension has a panel. /ext list' : 'No extension is loaded. /ext list', 'dim');
        K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue;
      }
      if (DK.current.focused() && (e.type === 'text' || (e.type === 'key' && e.name !== 'ctrl-c' && e.name !== 'ctrl-d'))) { // a focused panel has the keys; Esc gives them back
        let took = false;
        for (const k of e.type === 'text' ? [...e.text].map(panelKeyName) : [panelKeyName(e)]) took = DK.current.key(k) || took;
        if (took) { K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      }
      if (e.type === 'key' && e.name === 'escape' && R.current.delConfirm) { cancelDelConfirm(); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // Esc backs out of the type-the-name step to the card
      const card = headCard(S.current);
      const g = K.current.guard;
      // any different key ends the "this key was already down" suppression
      if (g?.heldKey && !(e.type === 'text' && e.text === g.heldKey)) g.heldKey = null;
      // Tab (composer empty) puts the card away into the status line until a NEW approval arrives
      // RESTORE-TUI: Tab with a draft focuses the card (the draft is kept, never queued or sent); Esc returns to the draft
      if (card && e.type === 'key' && e.name === 'tab' && B.current.text) { K.current.cardFocus = true; K.current.confirm = false; bump(n => n + 1); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      if (card && e.type === 'key' && e.name === 'escape' && R.current.denyReason) { R.current.denyReason = null; B.current = initialBuffer(); say('Deny cancelled. The card is still open.', 'dim'); bump(n => n + 1); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; } // Esc backs out of the Reason? prompt to y/n
      if (card && e.type === 'key' && e.name === 'escape' && K.current.cardFocus) { K.current.cardFocus = false; K.current.confirm = false; bump(n => n + 1); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      if (card && e.type === 'key' && e.name === 'tab' && !B.current.text) { for (const x of queueOf(S.current)) K.current.dismissed.add(x.callId); K.current.confirm = false; bump(n => n + 1); K.current.lastKeyAt = now; K.current.lastKeyCh = null; continue; }
      if (card && K.current.confirm && e.type === 'key') { K.current.confirm = false; bump(n => n + 1); } // any other key cancels a pending privileged confirm
      if (e.type === 'paste') {
        K.current.lastPasteAt = now;
        edit({ type: 'paste', text: e.text }); // a card never discards a paste
      } else if (e.type === 'text') {
        const ro = SC.current.rerunOffer; // RUN-TTY (VULCAN): the r offer's arm, held-key and repeat guard, judged at the first key into an empty composer
        if (ro && !B.current.text) ro.startOk = approvalKeyAllowed({ now, shownAt: ro.armedAt, lastKeyAt: K.current.lastKeyAt, heldKey: ro.heldKey, ch: e.text });
        if (card && approvalKey('text', e.text, now)) { /* consumed by the approval dialog */ }
        else if (!card && !B.current.text && LC.current.focused() && LC.current.key(null, e.text)) { /* consumed by the focused loop card (s halts, y confirms) */ }
        else if (!card && R.current.roster.focus && rosterKey(null, e.text)) { /* consumed by the roster */ }
        else if (!card && runExpandKey(e.text, now)) { /* ? on an open run card: the whole why */ }
        else if (!card && askKey(e.text, now)) { /* consumed by the open ask */ }
        else edit({ type: 'insert', text: e.text });
      } else if (e.type === 'key') {
        if (e.name === 'enter' && burst) edit({ type: 'newline' }); // startup keys only: never submitted
        else onKey(e, now);
      }
      K.current.lastKeyAt = now;
      K.current.lastKeyCh = e.type === 'text' ? e.text : null;
    }
  };
  onData.current = (chunk) => {
    const now = Date.now();
    DC.current.keypress(); // a keypress sends the companion dragon away, but not in its first moments
    finishIntroRef.current();
    // Enter is a newline only inside a real paste (bracketed, or several lines in one chunk: keys.js).
    // Its timing relative to the previous chunk says nothing: tmux, expect and SSH batch segments.
    const burst = false;
    const wasIdle = idleNow(now);
    K.current.lastDataAt = now;
    if (wasIdle) rearm.current(); // quox#1606: input ends idle at once (the roster's spinner and second ticks come back)
    const parsed = parseChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'), K.current.keys, B.current.text);
    K.current.keys = parsed.state;
    clearTimeout(K.current.danglingTimer);
    if (hasDangling(parsed.state)) {
      K.current.danglingTimer = setTimeout(() => {
        const f = flushDangling(K.current.keys);
        K.current.keys = f.state;
        handleEvents(f.events, Date.now(), false); // as paste text: inserted, never submitted
        bump(n => n + 1);
      }, PASTE_DANGLING_MS);
    }
    handleEvents(parsed.events, now, burst);
  };

  // QUOXON J2: `quox --conversation <id>` opens that conversation interactively.
  React.useEffect(() => {
    if (!resumeConversation || !api.conversationTurns) return undefined;
    let live = true;
    reconnecting(() => api.conversationTurns(resumeConversation)).then((turns) => {
      if (!live) return;
      if (!turns.length) {
        // C5: the conversation's first turn may still be running (nothing is stored until it ends).
        return api.runningTurn?.(resumeConversation).then((r) => {
          if (!live) return;
          if (r?.running) { dispatch({ type: 'ctx', ctx: { conversationId: resumeConversation } }); followTurn(resumeConversation, r.turnId); return; }
          say(`No saved turns for conversation ${resumeConversation} (not yours, expired after 7 days, or a typo). Starting a new conversation.`, 'warn');
        }) ?? say(`No saved turns for conversation ${resumeConversation} (not yours, expired after 7 days, or a typo). Starting a new conversation.`, 'warn');
      }
      dispatch({ type: 'resume', conversationId: resumeConversation, turns, ...(RH.current?.conversationId === resumeConversation ? { shown: true } : {}) }); // shown: the replayed snapshot already holds the turns
      return reattachIfRunning(resumeConversation);
    }, (e) => { if (!live || R.current.closed) return; if (e?.reconnectGaveUp) { resumeGaveUp(resumeConversation); return; } dispatch({ type: 'error', text: `could not load conversation ${resumeConversation}: ${e?.status ? `HTTP ${e.status}: ` : ''}${e?.message || 'failed'}` }); });
    return () => { live = false; };
  }, []);
  const startupRecheck = React.useRef(null);
  React.useEffect(() => {
    if (!startup) return undefined;
    let live = true;
    let timer = null;
    const slow = (note) => /is not answering/.test(note);
    // A slow collector keeps being probed (capped backoff, one timer, none once it answers) so the notice can settle itself.
    const recheck = (i) => {
      const delays = healthRecheckDelays; if (!healthRecheck || !delays?.length) return;
      timer = setTimeout(async () => {
        timer = null;
        let hl = null; try { hl = await healthRecheck(); } catch { hl = null; }
        if (!live) return;
        if (hl?.ok) { noteAnswering(); flushOutbox(); return; }
        recheck(Math.min(i + 1, delays.length - 1));
      }, delays[Math.min(i, delays.length - 1)]);
    };
    // A fresh window that cannot reach QuoxCORE is most likely racing a collector restart: say so (spinner) for the grace
    // window and only then fall back to "No QuoxCORE running". Connecting inside it says nothing.
    const graceThenSay = (note) => {
      const t0 = Date.now(); let tm = null;
      const spin = (t) => dispatch({ type: 'notify', patch: { spinner: t } });
      spin('QuoxCORE is restarting, retrying…');
      const step = async () => {
        tm = null;
        let hl = null; try { hl = await healthRecheck(); } catch { hl = null; }
        if (!live) return;
        if (hl?.ok) { spin(''); return; }
        if (Date.now() - t0 >= startupGraceMs) { spin(''); say(note, 'warn'); return; }
        tm = setTimeout(step, startupRetryMs);
      };
      tm = setTimeout(step, startupRetryMs);
      stopGrace = () => { clearTimeout(tm); spin(''); };
    };
    let stopGrace = null;
    startupRecheck.current = recheck;
    Promise.resolve().then(startup).then((note) => {
      if (!live || !note) return;
      if (neverAnswered && onConnect && /^No QuoxCORE running/.test(note) && !R.current.neverAsk && !R.current.neverAsked) { // ONBOARD-P2: never answered + dead URL = wrong address, not an outage
        const url = (/ at (\S+)/.exec(note) || [])[1] || 'the configured server';
        R.current.neverAsked = true; R.current.neverAsk = { stage: 'offer', url, at: Date.now() };
        say(askText(`Quox at ${url} has never answered from this machine. Connect to a different server?`, { action: 'ask for its address, check it is a Quox, then sign you in' }), 'ask');
        return;
      }
      if (/^No QuoxCORE running/.test(note) && healthRecheck && startupGraceMs > 0) { graceThenSay(note); return; }
      if (slow(note)) { if (startup.said) return; startup.said = true; } // once per session, even if the probe is mounted twice
      say(note, 'warn');
      if (slow(note)) recheck(0);
    }, () => {});
    return () => { live = false; clearTimeout(timer); stopGrace?.(); };
  }, []);
  // The server holds presence per user: any window's /afk, /dnd, /sleep, /back lands there. A window that is already open
  // re-reads it (mount + every presencePollMs) so they all agree. An unreadable read changes nothing.
  function applyServerAway(p) {
    if (!p || AWAY.current.afk || !(p.away === true || p.state === 'away' || p.state === 'sleeping')) return;
    const note = p.note || (p.state === 'sleeping' ? 'sleeping' : '');
    const explicit = p.dnd === true || note.toLowerCase().includes(DND_NOTE); const um = /until (\d\d):(\d\d)/.exec(note); // DND restored from the server note
    const sMs = Date.parse(p.since); const sOk = Number.isFinite(sMs) && sMs <= Date.now(); // the server knows when this away began: carry it, not this window's start
    if (sOk) AWAY.current.last = sMs;
    AWAY.current.afk = { at: sOk ? sMs : Date.now(), ...(sOk ? {} : { sinceUnknown: true }), note, dnd: true, ...(explicit ? { explicit: true, until: um ? untilEpoch({ h: Number(um[1]), m: Number(um[2]) }) : null } : {}) }; AWAY.current.col ||= newCollected(); if (sOk) AWAY.current.col.since = sMs;
    bump(n => n + 1);
  }
  React.useEffect(() => { // PRESENCE-SYNC: /back (or /afk, /dnd) in ANOTHER window of this user reaches this one
    if (!api.getPresence || !(presencePollMs > 0)) return undefined;
    let live = true;
    const t = setInterval(() => {
      api.getPresence().then((r) => {
        if (!live || !r?.ok || !r.presence) return; // unreadable: never a verdict
        const p = r.presence; const isAway = p.away === true || p.state === 'away' || p.state === 'sleeping';
        if (isAway) { applyServerAway(p); return; }
        const a = AWAY.current.afk;
        // present on the server: a window still showing away was ended elsewhere. Not while this window's own write is in flight / failed.
        if (a && !R.current.presenceUnsynced && Date.now() - (R.current.presenceSetAt || 0) > 15000) { archiveWindow(); AWAY.current.afk = null; bump(n => n + 1); }
      }, () => {});
    }, presencePollMs);
    return () => { live = false; clearInterval(t); };
  }, []);
  React.useEffect(() => { // AFK-SURVIVES-RESTART (owner 2026-10-28): a restarted window forgets AWAY; the server still knows. Read-only, never marks present; unreadable = as today.
    if (!api.getPresence) return undefined;
    let live = true; let timer = null;
    // owner live 2026-10-30 10:16: a restart onto a slow collector read nothing and defaulted DND off. An UNREADABLE presence
    // (error, timeout) is retried with backoff and never means "present"; only a successful read can say so.
    const attempt = (i) => {
    const retry = () => { if (live && i < presenceRetryDelays.length) timer = setTimeout(() => attempt(i + 1), presenceRetryDelays[i]); };
    api.getPresence().then((r) => {
      if (!r?.ok) { retry(); return; }
      if (!live) return;
      applyServerAway(r.presence);
    }, retry);
    };
    attempt(0);
    return () => { live = false; clearTimeout(timer); };
  }, []);
  React.useEffect(() => { // DND "until HH:MM": the deadline ends it (the owner is back at that time; collected items stay for /morningreport)
    const t = setInterval(() => { const a = AWAY.current.afk; if (a?.explicit && a.until && Date.now() >= a.until) dndOff(); }, 15000);
    return () => clearInterval(t);
  }, []);
  React.useEffect(() => { // E5: "While you were away" under the intro, after more than 2 h away
    if (!away) return undefined;
    let live = true;
    try { AWAY.current.last = away.read(profile); } catch { AWAY.current.last = null; }
    const last = AWAY.current.last;
    touchSeen(true);
    if (!BL.current && api.away && awayDue(last)) {
      api.away(new Date(last).toISOString()).then((d) => { if (live) dispatch({ type: 'object', obj: { type: 'away', data: { ...d, compact: true } } }); },
        (e) => { if (live && !BL.current) say(`While you were away: could not read the digest (${e?.status ? `HTTP ${e.status}` : e?.message || 'failed'}). /away to retry.`, 'warn'); });
    }
    return () => { live = false; touchSeen(true); };
  }, []);
  React.useEffect(() => { // --demo --autoplay: the whole journey with no input, on a fixed script (demo.autoplay.js)
    if (!demoAuto) return undefined;
    const P = { ...AUTOPLAY, ...demoAuto };
    const k = demoAuto.scale || 1; // tests shrink every wait by the same factor; the order never changes
    const wait = (ms) => new Promise((res) => setTimeout(res, ms / k));
    const until = async (pred, limit = 120000) => { for (let t = 0; t < limit && !R.current.closed; t += 25) { if (pred()) return true; await new Promise((res) => setTimeout(res, 25)); } return false; };
    const type = async (text, seed) => { for (const [i, d] of typingPlan(text, seed, { min: P.typeMinMs, max: P.typeMaxMs }).entries()) { if (R.current.closed) return; onData.current([...text][i]); await wait(d); } };
    (async () => {
      await wait(P.startMs);
      await type(AUTOPLAY_REQUEST, P.seed); await wait(P.afterTypeMs); onData.current('\r');
      if (!await until(() => S.current.approvals[0]?.displayedAt != null)) return;
      await wait(Math.max(P.approvalHoldMs, 450 * k)); // never shorter than the card's arming window + key-repeat guard
      say('autoplay presses y: approve', 'ok');
      onData.current('y'); await wait(P.afterKeyMs);
      if (!await until(() => !S.current.turn && !S.current.approvals.length && !S.current.running.length)) return;
      await wait(Math.max(P.afterTurnMs, 450 * k)); // never shorter than CARD_GONE_MS: an Enter right after the card closes is swallowed (matters only when tests shrink the waits)
      await type(AUTOPLAY_PROOF, P.seed + 1); await wait(P.afterTypeMs); onData.current('\r');
      await wait(P.finalHoldMs);
      if (P.exitAfterMs != null) { await wait(P.exitAfterMs); if (!R.current.closed) exit(); }
    })();
    return undefined;
  }, []);
  React.useEffect(() => { // --demo plays by itself
    if (!autoplay) return undefined;
    const t = setTimeout(() => { if (!S.current.turn && !R.current.closed) { dispatch({ type: 'user', text: autoplay }); runTurn(autoplay); } }, 600);
    return () => clearTimeout(t);
  }, []);
  React.useEffect(() => {
    if (!stdin) return undefined;
    if (isRawModeSupported) setRawMode(true);
    if (stdout?.isTTY) stdout.write(PASTE_ON);
    if (MO.current.on) mouseTerm(true); // /mouse on, saved for this profile
    const fn = (d) => onData.current(d);
    if (earlyInput) { // keys typed during startup: replayed exactly as if typed now (R3 D4: an Enter submits, it is not dropped)
      earlyInput.detach();
      for (const chunk of earlyInput.chunks.splice(0)) onData.current(chunk);
    }
    stdin.on('data', fn);
    return () => {
      R.current.closed = true;
      LC.current.dispose();
      R.current.abort?.abort(); // closing quoxon cancels the active stream (and its HTTP body)
      for (const k of ['fallbackTimer', 'ctrlCTimer']) clearTimeout(R.current[k]);
      clearTimeout(K.current.danglingTimer);
      clearTimeout(MO.current.toast?.timer);
      for (const t of R.current.pollTimers) clearTimeout(t);
      R.current.pollTimers.clear();
      R.current.pollWake?.();
      stdin.off('data', fn);
      if (stdout?.isTTY) stdout.write(PASTE_OFF);
      if (MO.current.view) { MO.current.view = null; try { stdout.direct(ALT_OFF); stdout.release(); } catch { /* closed */ } } // never leave the alternate screen up
      saverLeave(); // DRAGONS /screensaver: the same
      mouseTerm(false); // mouse tracking never outlives the client (or leaks into a /restart child)
      SND.current?.dispose?.(); // focus reporting off: it must not outlive the client (or leak into a /restart child)
      if (isRawModeSupported) setRawMode(false);
    };
  }, [stdin]);

  // ---- view ----------------------------------------------------------------------------------
  // Height of everything below the live blocks, measured after each layout; sizes the live region next frame.
  React.useLayoutEffect(() => { if (chromeRef.current) chromeH.current = measureElement(chromeRef.current).height; });
  // Frame cost (tick -> React commit), for measurement only (motionStats prop; tests and the bench).
  React.useLayoutEffect(() => {
    if (!motionStats || R.current.tickPerf == null) return;
    (motionStats.costs ||= []).push(performance.now() - R.current.tickPerf);
    R.current.tickPerf = null;
  });
  const s = S.current;
  syncApprovalRows(); // AS-24: the roster's approval rows follow the same model as the tally below (cards that just arrived too)
  const wNow = waitingTally(); // QUOXON: ONE tally of what is waiting; the divider and the footer both read it
  const busy = Boolean(s.turn);
  // Reveals: register what just landed, then give <Static> every leading item whose reveal has ended.
  const nowR = Date.now();
  let pendingHist = [];
  const sleeping = Boolean(R.current.sleep); // asleep: nothing is committed to scrollback, so waking loses nothing
  const saving = Boolean(R.current.saver); // DRAGONS /screensaver: the same, and the live region is empty (its writes are held)
  if (introDone.current && !sleeping && !saving) {
    const lim = commitLimit(s); // ASK-SETTLE: an armed run card stays live until it settles
    if (!motionOn) committedRef.current = Math.max(committedRef.current, lim);
    else {
      for (let i = committedRef.current; i < s.history.length; i++) registerFx(s.history[i], nowR);
      for (const b of s.blocks) registerFx(b, nowR);
      // The newest protocol stage stays live (its icon pulses) while it is the last thing that happened in the turn.
      const activeStage = (i) => isActiveStage(s, i);
      while (committedRef.current < lim && !fxActive(s.history[committedRef.current], nowR) && !activeStage(committedRef.current)) fxRef.current.delete(s.history[committedRef.current++].id);
      for (const r of R.current.roster.rows) if (!rosterSeen.current.has(r.key)) rosterSeen.current.set(r.key, nowR);
    }
    pendingHist = s.history.slice(committedRef.current);
  }
  const staticCols = columns != null ? cols : liveCols(stdout, cols); // history prints at the terminal's width NOW
  const staticItems = (() => { // QLOOP-LIVE: the committed history for <Static>; append-only, a settled loop card joins at the end
    let st = staticRef.current;
    const upto = Math.min(committedRef.current, s.history.length);
    if (st.seen > s.history.length || st.epoch !== epoch) st = staticRef.current = { list: [], seen: 0, deferred: [], epoch }; // /clear bumps the epoch: a reset that leaves history no shorter than before (one welcome, then one note) must still start the list over
    let list = st.list;
    for (; st.seen < upto; st.seen++) { const it = s.history[st.seen]; if (LC.current.held(it)) st.deferred.push(it); else list = [...list, it]; }
    if (st.deferred.length) { const done = st.deferred.filter((it) => !LC.current.held(it)); if (done.length) { st.deferred = st.deferred.filter((it) => !done.includes(it)); list = [...list, ...done]; } }
    st.list = list;
    return list;
  })();
  lastAppRender.current = nowR;
  // Composer ring: motion and colour both on. Thinking/tools cyan-purple, writing green, approval amber.
  const ring = motionOn && !mono() ? { ref: ringRef, active: busy, mode: ringMode({ approvals: s.approvals.length, act: s.turn?.act }) } : null;
  const queue = queueOf(s);
  const card = headCard(s); // quox#1492: null while the head card waits behind an open question
  syncGuard();
  // quox#1492: with a card up, the only questions drawn are the card's own next step (type the name to delete, the deny reason)
  const ownStep = R.current.delConfirm || R.current.denyReason;
  const cardOwnAsk = (a) => Boolean(ownStep) && (a.at ?? 0) >= (ownStep.at ?? Infinity);
  const burst0 = card && !signedOut ? batchFor(queue, card, { hold: cardHides }) : null; // APPROVAL-BURST: the head card's batch, if it has one
  const armed = card ? Date.now() - Math.max(card.displayedAt ?? card.shownAt ?? 0, K.current.guard?.since ?? 0) >= 300 : false;
  R.current.cardMidAnim = Boolean(card && motionOn && nowR - (card.displayedAt ?? card.shownAt) < 1000); // this render draws the card mid-animation (appDue keeps it due until a settled draw)
  if (motionStats && motionOn && card && card.displayedAt != null && !(motionStats.cards ||= []).some(x => x.card.callId === card.callId)) motionStats.cards.push({ card, org: orgShown() || null }); // the card took the draw-in path (a test renders it at fixed motionE)
  R.current.armedShown = armed;
  const ctxParts = [demoLabel && profile === 'demo' ? null : profile, orgShown(), (R.current.noAi && !s.ctx?.model ? NO_AI_STATUS : modelLabel(s.ctx, MC.current)), demoLabel ? (demoAuto ? 'demo data, nothing real runs' : null) : MD.current, R.current.rulesOn === false ? (rulesLabel(rules) ? 'rules: off' : null) : rulesLabel(rules), AR.current.on ? '↻ auto' : null, SV.current.chip ? { name: SV.current.chip.name, role: SV.current.chip.role } : null, SV.current.chip?.remote || null, ORC.current.on ? ORC.current.count : null]; // [8]: /orchestrator chip (watching N); [6],[7]: server chip, remote instance; [5]: auto-restart, context row of the status
  const caps = R.current.caps;
  const hint = MO.current.toast ? MO.current.toast.text : (busy ? `${caps.steer ? 'Enter steer' : 'Enter queue'} · Tab queue · ${caps.interrupt ? 'Esc stop' : 'Esc disconnects'}` : ''); // owner 22:12 "Lose this: Enter send · /help": only the hint a running turn needs is shown
  const placeholder = busy ? (caps.steer ? 'Type to steer (Enter) or queue (Tab)' : 'Type to queue (Enter or Tab)') : R.current.askArmed ? ASK_PROMPT : 'Ask Quox anything…';

  // DRAGONS: the delegation stage (delegationStage.js). Reconciled with the live rows on every render; it steps aside for an
  // explicit /dragon clip, /dragon-fly or the companion (each owns the canvas), and is drawn only while its plan fits.
  R.current.stage = stageSync(R.current.stage ?? STAGE_IDLE, s.blocks, Date.now());
  const stageNow = (() => {
    try {
      const st = R.current.stage, ch = st?.id ? st.agentId : null, cl = ch && stageClips(ch);
      if (!cl) R.current.stageFit = null; // no delegation on stage: the next one starts with no shrink history
      if (!cl || R.current.exiting || dragonActive() || flyActive() || DC.current.animating()) return null;
      // Approvals and questions take priority: the stage leaves in the SAME render that adds the card, so the taller chrome
      // (measured only after layout) can never meet a full-height stage and push the frame past the screen.
      if (card || s.approvals.length || (s.asks || []).length) return null;
      const ph = stagePhase(st, Date.now(), cl.timing).phase;
      if (ph === 'none' || ph === 'done') return null;
      const plan = stagePlanFor(ch);
      // VULCAN hold 1: a shrink hides the stage in THIS render (before Ink repaints the old, taller frame) for the debounce.
      // Measured 2026-12-18 (tmux): this does NOT keep scrollback clean. The terminal reflows the old frame and pushes its top
      // into scrollback at resize time, before SIGWINCH reaches us; no render can erase rows above the screen top.
      R.current.stageFit = stageShrinkHold(R.current.stageFit, plan, Date.now());
      return plan.mode === 'none' || R.current.stageFit.hidden ? null : plan;
    } catch { return null; }
  })();
  const stageRows = stageNow ? stageNow.rows : 0;
  R.current.stageShown = Boolean(stageNow);

  // The live region (unsettled blocks + chrome) must stay SHORTER than the screen: log-update can only
  // erase rows that are still on screen, and Ink's own tall-frame path loses a line of history (term.js).
  // A tall live tail shows its latest lines; the whole block prints to <Static> in full once it settles.
  function liveRegion(kids) {
    const rows = termRows(stdout);
    if (!rows || !kids.length) return kids;
    const max = Math.max(2, rows - (chromeH.current ?? 8) - 2 - stageRows); // DRAGONS: the delegation stage's rows count too
    // With the stage up there is no spare height, so the estimate also counts the one gap row each item may draw (historyGap).
    if (liveRows([...pendingHist, ...s.blocks], cols) + (stageRows ? pendingHist.length + s.blocks.length : 0) <= max) return kids;
    return [
      h(Box, { key: 'live-cap', paddingLeft: 2 }, h(Text, { color: c('dim'), wrap: 'truncate-end' }, clip('⋮ latest lines; the full reply prints when this part ends', cols - 2))),
      h(Box, { key: 'live-clip', height: max - 1, overflow: 'hidden', flexDirection: 'column', justifyContent: 'flex-end' },
        h(Box, { flexDirection: 'column', flexShrink: 0 }, ...kids))
    ];
  }

  // The ⏸ approval row under the status line already says how many wait: the "▶ N approvals waiting" line is then a duplicate.
  function approvalRowShown() {
    const ro = R.current.roster;
    if (!ro.on || !ro.rows.some(r => r.kind === 'approval')) return false;
    const v = rosterView({ rows: ro.rows, cols, termRows: termRows(stdout) ?? 40, max: MAX_ROSTER, on: ro.on, sel: ro.sel, focus: ro.focus, now: Date.now(), staleAt: signedOut ? ro.at || Date.now() : null });
    return v.mode === 'full' && v.lines.some(l => l.kind === 'approval');
  }

  /** EXT panels: the host-owned tab strip (only with 1+ panels) and, when one is open, its clipped lines above the composer. */
  /** AS-13: the OCULUS lane box: header (held slot), the last rows and answers, and the key hint. */
  function oculusLaneRows() {
    const v = OC.current.view(); if (!v.open) return [];
    const n = Math.max(3, Math.min(8, Math.floor(((termRows(stdout) ?? 24) - 12) / 3)));
    const body = v.lines.length ? v.lines.slice(-n) : [{ text: v.refused ? '' : 'Reading the OCULUS feed…', tone: 'dim' }];
    const hint = v.focused ? '  plain text: OCULUS · Esc/Ctrl+]: main' : '  Ctrl+]: OCULUS';
    // NO-TRUNCATE (owner 2026-11-17): every lane line (you:, errors, warnings, feed rows) wraps at the lane width, never cut
    const lines = body.map((l, i) => l.md ? h(Markdown, { key: i, text: l.md, cols: Math.max(1, cols - 2) }) : h(Text, { key: i, color: c(l.tone === 'warn' ? 'warn' : l.tone === 'ok' ? 'ok' : l.tone === 'accent' ? 'accent' : 'dim'), wrap: 'wrap' }, l.text || ' '));
    // quox#2222 (owner 2026-12-14): the lane re-printed its whole transcript on every repaint. Once the live region is as
    // tall as the terminal, Ink wipes and rewrites the screen on each render, and the terminal keeps every copy in its
    // scrollback. On a known terminal height the lane body gets a row budget; past it the newest rows stay in view
    // (as the live region does) and one line says older ones are hidden, so the block always repaints in place.
    const tr = termRows(stdout);
    const budget = tr ? Math.max(3, Math.floor(tr / 2) - 3) : null;
    const est = budget ? body.reduce((k, l) => k + Math.max(1, l.md ? markdownRows(l.md, Math.max(1, cols - 2)) : wrapRows(l.text || ' ', Math.max(1, cols - 2))), 0) : 0;
    const clipped = budget != null && est > budget;
    return [
      h(Box, { key: 'oc-head', paddingLeft: 1 }, h(Box, { flexShrink: 0 }, h(Text, { color: c(v.focused ? 'accent' : 'dim'), bold: v.focused, inverse: v.focused }, ` ${v.header} `)), h(Text, { color: c('dim'), wrap: 'truncate-end' }, `${v.asking ? '  ◐ answering' : ''}${hint}`)), // the header (held slot) never truncates; the hint gives way
      clipped ? h(Box, { key: 'oc-cap', paddingLeft: 2 }, h(Text, { color: c('dim'), wrap: 'truncate-end' }, clip('⋮ newest OCULUS lines; older ones are hidden to fit this window', cols - 2))) : null,
      clipped
        ? h(Box, { key: 'oc-body', height: budget - 1, overflow: 'hidden', flexDirection: 'column', justifyContent: 'flex-end', paddingLeft: 2, width: cols }, h(Box, { flexDirection: 'column', flexShrink: 0 }, ...lines))
        : h(Box, { key: 'oc-body', flexDirection: 'column', paddingLeft: 2, width: cols }, ...lines)
    ];
  }
  function extPanelRows() {
    const ps = DK.current.panels(); if (!ps.length) return [];
    const open = DK.current.shown();
    const rowsN = DK.current.regionHeight(termRows(stdout));
    const theme = { name: mono() ? 'mono' : isLight() ? 'light' : 'dark', color: !mono(), unicode: /utf-?8/i.test(String(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || '')) };
    const out = [h(Box, { key: 'ext-tabs', paddingLeft: 1 }, ...ps.map(p => h(Text, { key: p.name, color: c(p.focused ? 'accent' : 'dim'), bold: p.focused, inverse: p.focused }, ` ${p.title} `)), h(Text, { key: 'ext-hint', color: c('dim') }, DK.current.focused() ? '  Esc: composer  Ctrl+]: next' : '  Ctrl+]: focus'))];
    if (open) {
      const lines = DK.current.renderPanel(open, { width: Math.max(1, cols - 2), height: rowsN, theme });
      out.push(h(Box, { key: 'ext-body', flexDirection: 'column', paddingLeft: 1 }, ...lines.map((l, i) => h(Text, { key: i, wrap: 'truncate-end' }, l || ' '))));
    }
    return out;
  }
  function rosterNode() {
    const ro = R.current.roster;
    const view = rosterView({ rows: ro.rows, cols, termRows: termRows(stdout) ?? 40, max: MAX_ROSTER, on: ro.on, sel: ro.sel, focus: ro.focus, now: Date.now(), motion: rosterMotion() && !idleNow(), staleAt: signedOut ? ro.at || Date.now() : null });
    const row = ro.rows[ro.sel];
    return h(Roster, {
      view, cols,
      peek: ro.focus && ro.peek ? peekLines(row, Date.now()) : [],
      fx: motionOn ? (key) => rosterFx(key, Date.now()) : null,
      confirm: ro.focus && ro.confirm ? `Stop ${ro.confirm.kind} "${whole(ro.confirm.name)}"? y to stop, any other key cancels` : null,
      hint: ro.focus && !ro.confirm ? '↑↓ select · Enter peek · s stop · Esc back' : null
    });
  }

  if (saving) { // DRAGONS /screensaver: the art is on the alternate screen (direct writes); Ink keeps Static and an empty live region, held until it ends
    return h(FrameContext.Provider, { value: framesRef.current }, h(Box, { flexDirection: 'column' },
      h(Static, { key: `static-${epoch}`, items: staticItems }, (it, i) => h(Box, { key: it.id, flexDirection: 'column' }, h(HistoryItem, { item: it, cols: staticCols, gap: historyGap(staticItems[i - 1], it, termRows(stdout)) })))));
  }
  if (sleeping) { // the screensaver replaces the live region only; Static (scrollback) is frozen, the transcript untouched
    const rows = Math.max(8, (termRows(stdout) ?? 24) - 1), sl = R.current.sleep;
    return h(FrameContext.Provider, { value: framesRef.current }, h(Box, { flexDirection: 'column' },
      h(Static, { key: `static-${epoch}`, items: staticItems }, (it, i) => h(Box, { key: it.id, flexDirection: 'column' }, h(HistoryItem, { item: it, cols: staticCols, gap: historyGap(staticItems[i - 1], it, termRows(stdout)) }))),
      h(SleepScreen, { lines: sourceLines(S.current, cols, rows), cols, rows, startedAt: sl.startedAt, wakeAt: sl.wakeAt, still: sl.still })));
  }
  const ruleAbove = endsInRule({ card, asks: s.asks || [], background: s.background, pending: s.pending, steering: s.steering, countdown: Boolean(AR.current.timer && AR.current.endsAt) }) && !(SU.current.isOpen() || LI.current.isOpen() || CN.current.isOpen());
  const ghostText = !CN.current.isOpen() && !PK.current.isOpen() && !card ? PL.current.ghost() : null; // QUOXON-PREDICTIVE-INPUT: what Tab would add, from the same row the palette highlights
  return h(FrameContext.Provider, { value: framesRef.current }, h(Box, { flexDirection: 'column' },
    // Nothing enters <Static> before the intro settles: Static is index-based, so prepending the intro to
    // already-printed items would drop it (and reprint the rest).
    h(Static, { key: `static-${epoch}`, items: introDone.current ? staticItems : [] }, (it, i) => h(Box, { key: it.id, flexDirection: 'column' }, h(HistoryItem, { item: it, cols: staticCols, gap: historyGap(staticItems[i - 1], it, termRows(stdout)) }))),
    introDone.current ? null : h(Box, { key: 'intro-live', flexDirection: 'column' }, h(Intro, { item: introItem, cols, dragon: introDragon, progress: Math.min(1, (Date.now() - introStart.current) / introMs) })),
    liveRegion([
      ...pendingHist.map((it, i) => h(Box, { key: it.id, flexDirection: 'column' }, h(FxItem, { item: it, cols, fxFor, gap: historyGap(i ? pendingHist[i - 1] : s.history[committedRef.current - 1], it, termRows(stdout)), active: busy && it.kind === 'trace' && i === pendingHist.length - 1 && !s.blocks.length }))),
      ...s.blocks.map((b, i) => { const gap = historyGap(i ? s.blocks[i - 1] : (pendingHist[pendingHist.length - 1] ?? s.history[committedRef.current - 1]), b, termRows(stdout)); return h(Box, { key: b.id, flexDirection: 'column' }, motionOn && revealTimingFor(b) ? h(FxItem, { item: b, cols, live: true, fxFor, ignition: feats().ignition, gap }) : h(HistoryItem, { item: b, cols, live: true, gap })); })]),
    stageNow ? h(DragonDelegationStage, { key: 'dragon-stage', st: R.current.stage, plan: stageNow, env }) : null,
    h(DragonLive, { key: 'dragon', cols }),
    flyActive(nowR) ? h(FlyLive, { key: 'dragon-fly', cols, rows: termRows(stdout), startedAt: R.current.fly.startedAt, still: R.current.fly.still, chromeH: chromeH.current }) : null,
    dragonTalkVisible(nowR) ? h(DragonTalk, { key: 'dragon-talk', cols, label: R.current.dragonTalk.label, talking: !R.current.dragonTalk.armed && !R.current.dragonTalk.endedAt, since: R.current.dragonTalk.since, still: !motionOn || mono() }) : null,
    h(DragonCompanionLive, { key: 'dragon-companion', ctl: DC.current, cols, rows: termRows(stdout) ?? 24 }),
    h(Box, { key: 'chrome', ref: chromeRef, flexDirection: 'column' },
    busy ? h(Working, { key: 'working', motion: motionOn && !R.current.exiting, handoff: feats().handoff, tokens: turnTokens(s.turn), act: s.turn.act, activity: describeActivity(s), since: s.turn.startedAt, interrupting: s.turn.status === 'interrupting', escLabel: caps.interrupt ? null : 'Esc disconnects', width: cols }) : null,
    ...LC.current.pinned().map((lc) => h(Box, { key: `loopcard-${lc.id}`, marginTop: 1 }, h(LoopCardView, { item: { card: lc }, cols, pinned: true }))), // QLOOP-LIVE: running loops are pinned above the composer
    // PIN-GLITCH: while the PIN pad is open the pad is the whole question (its subject names the action). Keeping the card body above it
    // pushed the live region to the terminal height, and Ink then wipes and rewrites the whole screen on every keystroke and poll.
    SU.current.isOpen() ? null : card && burst0 ? h(BatchCard, { model: batchModel(burst0), cols, armed, motionE: motionOn && nowR - (card.displayedAt ?? card.shownAt) < 1000 ? (nowR - (card.displayedAt ?? card.shownAt)) / 1000 : null }) : card ? h(ApprovalCard, { card, org: orgShown() || null, cols, armed, room: cardRoom(), motionE: motionOn && nowR - (card.displayedAt ?? card.shownAt) < 1000 ? (nowR - (card.displayedAt ?? card.shownAt)) / 1000 : null, signedOut: Boolean(signedOut), draftHint: R.current.denyReason ? 'reason' : K.current.cardFocus ? 'focus' : (B.current.text ? 'draft' : null), confirm: K.current.confirm, position: { i: 1, n: queue.length, others: otherSessionsCount(queue) } }) : null,
    ...(s.asks || []).filter(a => !card || cardOwnAsk(a)).map(a => h(Box, { key: a.id, flexDirection: 'column' }, signedOut && a.answering ? h(Box, { marginTop: 1, paddingLeft: 2, width: cols }, h(Text, { color: c('warn') }, WALK_PAUSED_LINE)) : h(AskCard, { text: a.text, cols, answering: a.answering || null }))), // SIGNED-OUT-SUSPEND: signed out, an ANSWERING prompt is paused, not actionable // ASK-SETTLE: open asks are live; quox#1492: one waits behind a card that was up first
    // TODO(contract v2): background agents. `background.status` is NOT in events v1, so nothing sets s.background today.
    s.background > 0 ? h(Box, { paddingLeft: 2 }, h(Text, { color: c('dim') }, `Waiting for ${s.background} background agent${s.background === 1 ? '' : 's'} to finish`)) : null,
    h(Pending, { pending: s.pending, steering: s.steering, cols }),
    AR.current.timer && AR.current.endsAt ? h(Box, { key: 'restart-countdown', paddingLeft: 2 }, h(Text, { color: c('accent'), bold: true }, countdownLine(Math.max(1, Math.ceil((AR.current.endsAt - Date.now()) / 1000)), cols, { waiting: Boolean(AR.current.waiting) }))) : null,
    ...oculusLaneRows(),
    ...extPanelRows(),
    bgRunLine(),
    ruleAbove ? null : h(Box, { marginTop: 1 }),
    SU.current.isOpen() ? h(StepUpCard, { view: SU.current.view(), cols }) : LI.current.isOpen() ? h(LoginCard, { ...LI.current.view(), cols, profile }) : CN.current.isOpen() ? h(ConnectCard, { ...CN.current.view(), cols })
      : ring ? h(RingComposer, { buf: B.current, cols, mode: demoLabel ? 'demo' : MD.current, busy, placeholder, name: SN.current.name, model: ctxParts[2], topRule: !ruleAbove, ghost: ghostText, target: OC.current.focused() ? 'OCULUS' : SN.current.slotTarget || null, approvals: barWaiting(wNow, s.notify, Boolean(blocked)), ring, divider: s.divider ? { d: s.divider, slow: dividerSlowRef.current } : null })
        : h(Composer, { buf: B.current, cols, mode: demoLabel ? 'demo' : MD.current, busy, placeholder, name: SN.current.name, model: ctxParts[2], topRule: !ruleAbove, ghost: ghostText, target: OC.current.focused() ? 'OCULUS' : SN.current.slotTarget || null, approvals: barWaiting(wNow, s.notify, Boolean(blocked)) }),
    !CN.current.isOpen() && PK.current.isOpen() && !card ? h(ListView, { ...PK.current.view(), cols }) : !CN.current.isOpen() && PL.current.isOpen() && !card ? h(ListView, { ...PL.current.view(), cols }) : null,
    h(RowsBar, { rows: RW.current.view(), cols, limit: { grid: QPE_GRID, n: qpeRowsSetting(api.settings?.()) } }),
    h(PresentBar, { stepUp: SU.current, cols }),
    h(StatusLine, { cols, slot: where.current.slot, agent: statusAgent({ attached: where.current.agent }), groups: [...SC.current.rooms].map(([name, e]) => ({ name, unread: e.unread })), parts: ctxParts, right: hint }),
    h(WaitingNotice, { items: s.waiting.filter(x => K.current.dismissed.has(x.callId)), cols }),
    h(NotifyBar, { approvals: wNow.approvals ?? s.notify.approvals /* AS-24: the one tally */, error: s.notify.error, cols, signedOut: Boolean(blocked), hideCount: approvalRowShown(), away: Boolean(AWAY.current.afk), awaySince: AWAY.current.afk?.sinceUnknown ? 0 : AWAY.current.afk?.at || 0, awayUnknown: Boolean(AWAY.current.afk?.sinceUnknown), dndUntil: AWAY.current.afk?.until || 0, dnd: Boolean(AWAY.current.afk?.explicit), awayCount: wNow.approvals ?? Math.max(s.notify.approvals || 0, [...s.approvals, ...s.waiting].length), dndCount: wNow.total /* QUOXON: the same tally as the divider (waiting.js) */, inbox: AWAY.current.afk ? '' : (s.notify.inboxBar || ''), spinner: s.notify.spinner || '', alerts: [...(s.notify.providerLines || []), ...(R.current.roster.all ? [] : R.current.roster.alerts)] }),
    rosterNode())));
}

/** A live item that may be revealing: re-renders on every clock frame by itself (not the app). */
function FxItem({ item, cols, live = false, fxFor, active = false, ignition = false, gap }) {
  const now = useFrame();
  const running = item.kind === 'tool' && item.status === 'running';
  const pulse = running || active ? now : null;
  const fx = fxFor(item, now);
  // expressive: a running tool row ignites as it lands (a short warm flare, motion/level.js ignitionGlow)
  const ignite = ignition && running && fx ? ignitionGlow(fx.e * 1000) : 0;
  return h(HistoryItem, { item, cols, live, fx, pulse, ignite, gap });
}
export { COLORS };
