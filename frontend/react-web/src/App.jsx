import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { restoreCaptureProtection, changeCaptureProtection } from "./capture-protection.mjs";
import CaptureProtectionSettings from "./CaptureProtectionSettings";
import DesktopDownload from "./DesktopDownload";
import { authFetch } from "./auth.mjs";
import { transcribeAudio } from "./transcription.mjs";
import { startChunkRecorder, captureSystemAudio, captureMicrophone } from "./audio-capture.mjs";
import AnswerContent from "./AnswerContent";
import Icon from "./Icon";
import { isAcknowledgement } from "./speech-filter.mjs";
import { hoverTitle } from "./hover-title.mjs";
import { clampHudOpacity, MIN_HUD_OPACITY } from "./hud-opacity.mjs";
import { fetchSubscriptionStatus, lowCallWarning, timeRemainingWarning, sendHeartbeat } from "./subscriptions.mjs";
import SubscriptionPricing from "./SubscriptionPricing";
import UserProfileModal from "./UserProfileModal";
import FeedbackModal from "./FeedbackModal";
import RatingPopup from "./RatingPopup";
import ResumeUploadButton from "./ResumeUploadButton";
import ProfileOnboarding, { shouldShowProfileOnboarding } from "./ProfileOnboarding";
import { getJobProfile, saveJobProfile } from "./job-profile.mjs";
import InterviewHistory from "./InterviewHistory";
import "./overlay.css";

// Vite proxies API requests; FastAPI serves them directly in the desktop app.
const API = import.meta.env.VITE_API_URL || "";
const load = (k, d = "") => localStorage.getItem(k) ?? d;
const desktop = window.desktop; // exposed by the Electron preload script
// On Linux the desktop app records its default input, which it routes to the PulseAudio monitor (system audio).
const useDeviceInput = desktop?.platform === "linux";

// Whisper-family STT models fabricate these stock phrases (from their training captions) when fed
// near-silent/background-noise audio with no real speech. Nobody said them — drop them outright so
// they never pollute the transcript or trigger a spurious auto-answer.
const HALLUCINATED_PHRASES = new Set([
  "thank you", "thank you.", "thanks for watching", "thanks for watching.",
  "thank you for watching", "thank you for watching.", "please subscribe", "please subscribe.",
  "bye", "bye.", "bye-bye", "bye-bye.", "see you next time", "see you next time.",
  "i'll see you next time", "i'll see you next time.", "you", "you.",
]);

function isHallucinatedChunk(text) {
  const normalized = text.trim().toLowerCase().replace(/^[.!?\s]+|[.!?\s]+$/g, "");
  return HALLUCINATED_PHRASES.has(normalized) || HALLUCINATED_PHRASES.has(normalized + ".");
}

// Pace auto-scrolling while the answer streams in, instead of jumping to the bottom on every
// token, so each new line stays visible long enough to actually read before it scrolls away.
const ANSWER_AUTO_SCROLL_INTERVAL_MS = 600;
const ANSWER_CONNECT_TIMEOUT_MS = 12000;
const ANSWER_STREAM_IDLE_TIMEOUT_MS = 30000;
const ANSWER_MAX_ATTEMPTS = 2;

const notifyExpired = () => window.dispatchEvent(new Event("auth-expired"));
// Plans that grant a single call window tracked via call_time_remaining_seconds: the hourly
// paid plan and the free trial granted automatically at signup.
const SINGLE_CALL_PLANS = ["hourly_call", "free_trial"];
const hasAvailableCall = (subscription) =>
  subscription?.status === "active" &&
  (subscription.calls_remaining === null || subscription.calls_remaining > 0 ||
    subscription.call_time_remaining_seconds > 0);
// Don't re-ask for a few days after the user dismisses the rating popup without rating.
const RATING_SNOOZE_MS = 3 * 24 * 3600 * 1000;

export default function App({ onSignOut, currentUser = null, isAdmin = false, initialSubscription = null, localNetwork = true, storeUrl = null }) {
  const [resume, setResume] = useState(load("resume"));
  const [jd, setJd] = useState(load("jd"));
  const [transcript, setTranscript] = useState("");
  const [manualQ, setManualQ] = useState("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  // Completed Q&A pairs from earlier in the call, kept so a new question never wipes out the
  // previous answer — it's appended below instead. Capped to the last entry (plus the
  // in-progress one) so the view doesn't grow unbounded during a long interview.
  const [qaLog, setQaLog] = useState([]);
  const questionRef = useRef("");
  const answerRef = useRef("");
  const [listening, setListening] = useState(false);
  const [captureStarting, setCaptureStarting] = useState(false);
  const [captureMode, setCaptureMode] = useState("system");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const historyRef = useRef([]);
  const streamRef = useRef(null);
  const sourceStreamsRef = useRef([]);
  const stopRecorderRef = useRef(null);
  const startingRef = useRef(false);
  const captureSessionRef = useRef(0);
  const transcriptEpochRef = useRef(0);
  const transcriptionQueueRef = useRef(Promise.resolve());
  const transcriptRef = useRef("");
  const answerSessionIdRef = useRef(`${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);
  const lastAnsweredRef = useRef("");
  const autoAnswerPendingRef = useRef(null);
  const activityVersionRef = useRef(0);
  const busyRef = useRef(false);
  const audioCtxRef = useRef(null);
  const [onTop, setOnTop] = useState(load("onTop", "true") === "true");
  const [opacity, setOpacityState] = useState(() => clampHudOpacity(load("opacity", "0.85")));
  const setOpacity = (value) => setOpacityState(clampHudOpacity(value));
  const answerScrollRef = useRef(null);
  const followAnswerRef = useRef(true);
  const lastAnswerAutoScrollRef = useRef(0);
  const [captureProtection, setCaptureProtection] = useState({ supported: false, requested: false, status: "loading" });
  const [capturePending, setCapturePending] = useState(true);
  const [captureError, setCaptureError] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [controlsExpanded, setControlsExpanded] = useState(false);
  const [showFeedback, setShowFeedback] = useState(false);
  const [ratingPopup, setRatingPopup] = useState(null); // null | "trial" | "paid"
  const [showProfileOnboarding, setShowProfileOnboarding] = useState(() => shouldShowProfileOnboarding());
  const [subscription, setSubscription] = useState(initialSubscription);
  const [subExpired, setSubExpired] = useState(!hasAvailableCall(initialSubscription));
  const [showPricingModal, setShowPricingModal] = useState(false);
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showHistoryModal, setShowHistoryModal] = useState(false);
  const [followAnswer, setFollowAnswer] = useState(true);
  const [tokenUsage, setTokenUsage] = useState(null);
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState("");

  const lowCalls = lowCallWarning(subscription);
  const timeWarning = timeRemainingWarning(subscription);
  const wasListening = useRef(false);
  const refreshSubscription = useCallback(() => {
    fetchSubscriptionStatus(API, fetch, localStorage, notifyExpired)
      .then((data) => {
        setTokenUsage(data.token_usage);
        if (data.has_active && data.subscription) {
          setSubscription(data.subscription);
          setSubExpired(!hasAvailableCall(data.subscription));
        } else {
          setSubscription(null);
          setSubExpired(true);
        }
      })
      .catch(() => {});
  }, []);
  // Offers the rating popup once per plan "context" (trial vs paid), skipping users who
  // already rated, or who recently dismissed it without rating.
  function maybeOfferRating(planId) {
    if (!planId) return;
    const context = planId === "free_trial" ? "trial" : "paid";
    if (localStorage.getItem(`techprep_rated_${context}`)) return;
    const snoozedAt = Number(localStorage.getItem(`techprep_rating_snooze_${context}`) || 0);
    if (snoozedAt && Date.now() - snoozedAt < RATING_SNOOZE_MS) return;
    setRatingPopup(context);
  }
  function closeRatingPopup() {
    if (ratingPopup) localStorage.setItem(`techprep_rating_snooze_${ratingPopup}`, String(Date.now()));
    setRatingPopup(null);
  }
  // Heartbeat must resolve BEFORE the status refresh: otherwise a status check that lands
  // first (e.g. right after reopening the app post-disconnect) could see the un-extended,
  // already-elapsed valid_until and mark the subscription expired before the heartbeat gets
  // a chance to refund the disconnected time.
  const checkIn = useCallback(
    () => sendHeartbeat(API, fetch, localStorage, notifyExpired).then(refreshSubscription),
    [refreshSubscription]
  );

  useEffect(checkIn, [checkIn]);
  // A call is counted when it starts, so reload the balance once the user stops listening.
  useEffect(() => {
    if (wasListening.current && !listening) {
      refreshSubscription();
      maybeOfferRating(subscription?.plan_id);
    }
    wasListening.current = listening;
  }, [listening, refreshSubscription]);
  // Poll while a single-call window (hourly plan or free trial) is running so the "time left"
  // warning appears even during one long continuous listening session, not just between calls.
  useEffect(() => {
    if (!SINGLE_CALL_PLANS.includes(subscription?.plan_id) || !Number.isFinite(subscription?.call_time_remaining_seconds)) return;
    const id = setInterval(refreshSubscription, 30000);
    return () => clearInterval(id);
  }, [subscription?.plan_id, subscription?.call_time_remaining_seconds, refreshSubscription]);

  // Send a periodic heartbeat while a call window is running. If the gap between heartbeats is
  // larger than expected (app lost power/network), the server refunds that gap to the call
  // window so a disconnect doesn't eat into paid call time.
  const callWindowRunning =
    subscription?.status === "active" &&
    ((SINGLE_CALL_PLANS.includes(subscription.plan_id) && subscription.session_start) ||
      (subscription.plan_id === "monthly" && subscription.call_time_remaining_seconds > 0));
  useEffect(() => {
    if (!callWindowRunning) return;
    const id = setInterval(checkIn, 15000);
    // Also check in immediately when the browser/app regains connectivity, so a reconnect is
    // detected (and any lost time refunded) as soon as possible rather than waiting for the
    // next interval tick.
    window.addEventListener("online", checkIn);
    return () => {
      clearInterval(id);
      window.removeEventListener("online", checkIn);
    };
  }, [callWindowRunning, checkIn]);

  function openProfile() {
    setShowProfileModal(true);
    setProfileLoading(true);
    setProfileError("");
    setTokenUsage(null);
    fetchSubscriptionStatus(API, fetch, localStorage, notifyExpired)
      .then((data) => {
        setSubscription(data.subscription);
        setSubExpired(!hasAvailableCall(data.subscription));
        setTokenUsage(data.token_usage);
      })
      .catch((error) => setProfileError(`Cannot load usage: ${error.message}`))
      .finally(() => setProfileLoading(false));
  }

  useEffect(() => {
    if (!desktop) return;
    let active = true;
    restoreCaptureProtection(desktop, localStorage)
      .then(({ state, error }) => {
        if (active) { setCaptureProtection(state); setCaptureError(error); }
      })
      .catch((e) => { if (active) setCaptureError("Cannot read capture protection: " + e.message); })
      .finally(() => { if (active) setCapturePending(false); });
    return () => { active = false; };
  }, []);

  async function requestCaptureProtection(enabled) {
    setCapturePending(true);
    setCaptureError("");
    try {
      const state = await changeCaptureProtection(desktop, localStorage, enabled);
      setCaptureProtection(state);
    } catch (error) {
      setCaptureError("Cannot change capture protection: " + error.message);
      if (typeof error.requested === "boolean") {
        setCaptureProtection((state) => ({ ...state, requested: error.requested, status: "failed", error: error.message }));
      }
    } finally {
      setCapturePending(false);
    }
  }

  useEffect(() => localStorage.setItem("resume", resume), [resume]);
  useEffect(() => localStorage.setItem("jd", jd), [jd]);
  useEffect(() => {
    let cancelled = false;
    if (!currentUser) return () => {};
    getJobProfile(API, fetch, localStorage, notifyExpired)
      .then((profile) => {
        if (cancelled || !profile) return;
        if (!resume.trim() && profile.resume) {
          setResume(profile.resume);
          localStorage.setItem("resume_uploaded_at", localStorage.getItem("resume_uploaded_at") || String(Date.now()));
        }
        if (!jd.trim() && profile.jd) setJd(profile.jd);
        if (profile.resume || profile.jd) setShowProfileOnboarding(false);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [currentUser]);

  async function saveProfileContext(nextResume = resume, nextJd = jd) {
    localStorage.setItem("resume", nextResume);
    localStorage.setItem("jd", nextJd);
    if (nextResume.trim()) {
      localStorage.setItem("resume_uploaded_at", localStorage.getItem("resume_uploaded_at") || String(Date.now()));
    }
    await saveJobProfile(API, { resume: nextResume, jd: nextJd }, fetch, localStorage, notifyExpired);
  }
  useEffect(() => localStorage.setItem("opacity", String(opacity)), [opacity]);
  // Follow the streaming answer unless the user has scrolled up to read earlier text. While
  // streaming, pace the auto-scroll (instead of jumping to the bottom on every token) so lines
  // stay on screen long enough to read before the view advances; once the answer finishes, snap
  // straight to the end so nothing is left out of view.
  useEffect(() => {
    questionRef.current = question;
  }, [question]);
  useEffect(() => {
    answerRef.current = answer;
  }, [answer]);

  useEffect(() => {
    const box = answerScrollRef.current;
    if (!box) return;
    if (!answer) {
      followAnswerRef.current = true;
      lastAnswerAutoScrollRef.current = 0;
      // Only snap to the top when there's no archived Q&A above to preserve; otherwise stay put
      // so the just-archived previous answer remains visible instead of jumping out of view.
      if (!qaLog.length) box.scrollTop = 0;
      return;
    }
    if (!followAnswerRef.current) return;
    const scrollToEnd = (behavior) => box.scrollTo({ top: box.scrollHeight, behavior });
    if (!busy) {
      scrollToEnd("smooth");
      return;
    }
    const now = Date.now();
    if (now - lastAnswerAutoScrollRef.current >= ANSWER_AUTO_SCROLL_INTERVAL_MS) {
      lastAnswerAutoScrollRef.current = now;
      scrollToEnd("smooth");
    }
  }, [answer, question, busy, qaLog]);
  function trackAnswerScroll(event) {
    const box = event.currentTarget;
    const isNearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 50;
    followAnswerRef.current = isNearBottom;
    setFollowAnswer(isNearBottom);
  }

  function scrollToBottom() {
    const box = answerScrollRef.current;
    if (box) {
      box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
      followAnswerRef.current = true;
      setFollowAnswer(true);
    }
  }
  useEffect(() => {
    if (!desktop) return;
    localStorage.setItem("onTop", String(onTop));
    desktop.setAlwaysOnTop(onTop);
  }, [onTop]);
  useEffect(() => {
    if (!desktop) return;
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";
    document.body.style.margin = "0";
  }, []);
  function sendChunk(blob, epoch, flushedOnQuiet, captureSession) {
    const activity = activityVersionRef.current;
    transcriptionQueueRef.current = transcriptionQueueRef.current.then(async () => {
      if (epoch !== transcriptEpochRef.current) return;
      try {
        const { text, directQuestion } = await transcribeAudio(API, blob, fetch, localStorage, notifyExpired);
        if (epoch === transcriptEpochRef.current && text.trim() && !isHallucinatedChunk(text)) {
          transcriptRef.current = (transcriptRef.current + " " + text.trim()).slice(-20000);
          setTranscript(transcriptRef.current);
          if (streamRef.current) setStatus("Listening…");
          if (flushedOnQuiet && directQuestion && activity === activityVersionRef.current &&
              captureSession === captureSessionRef.current && streamRef.current &&
              transcriptRef.current.startsWith(lastAnsweredRef.current) &&
              transcriptRef.current.slice(lastAnsweredRef.current.length).trim() === text.trim()) {
            autoAnswerPendingRef.current = { captureSession, activity, epoch };
            tryAutoAnswer();
          }
        }
      } catch (e) {
        if (epoch !== transcriptEpochRef.current) return;
        if (e.message && (e.message.includes("402") || e.message.toLowerCase().includes("subscription"))) {
          stopListening();
          setSubExpired(true);
          setStatus("Subscription expired. Please renew access.");
          return;
        }
        setStatus("Transcription error: " + e.message);
      }
    });
  }

  function clearTranscript() {
    transcriptEpochRef.current++;
    transcriptionQueueRef.current = Promise.resolve();
    transcriptRef.current = "";
    lastAnsweredRef.current = "";
    autoAnswerPendingRef.current = null;
    answerSessionIdRef.current = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    setTranscript("");
  }

  function clearWorkspace() {
    clearTranscript();
    setManualQ("");
    setStatus(streamRef.current ? "Listening…" : "Transcript cleared.");
  }

  function handleEndSession() {
    if (!qaLog.length && !question && !answer) return;
    if (window.confirm("End this interview session and clear the screen? (All questions and answers remain preserved in your Interview History)")) {
      setQaLog([]);
      setQuestion("");
      setAnswer("");
      clearTranscript();
      setStatus("Session ended.");
    }
  }

  function tryAutoAnswer() {
    const pending = autoAnswerPendingRef.current;
    if (!pending || busyRef.current) return;
    if (pending.captureSession !== captureSessionRef.current ||
        pending.epoch !== transcriptEpochRef.current ||
        pending.activity !== activityVersionRef.current || !streamRef.current) {
      autoAnswerPendingRef.current = null;
      return;
    }
    const fullTranscript = transcriptRef.current;
    const newSpeech = fullTranscript.startsWith(lastAnsweredRef.current)
      ? fullTranscript.slice(lastAnsweredRef.current.length).trim()
      : fullTranscript.trim();
    autoAnswerPendingRef.current = null;
    if (!newSpeech) return;
    lastAnsweredRef.current = fullTranscript;
    if (isAcknowledgement(newSpeech, currentUser)) {
      setStatus("Acknowledgement ignored. Waiting for an interview question.");
      return;
    }
    setStatus("Checking for a complete interview question…");
    getAnswer(newSpeech);
  }

  function queueAutoAnswer(captureSession) {
    const activity = activityVersionRef.current;
    const epoch = transcriptEpochRef.current;
    transcriptionQueueRef.current.then(() => {
      if (captureSession !== captureSessionRef.current ||
          activity !== activityVersionRef.current || epoch !== transcriptEpochRef.current) return;
      autoAnswerPendingRef.current = { captureSession, activity, epoch };
      tryAutoAnswer();
    });
  }

  async function startListening(mode = "system") {
    if (startingRef.current || streamRef.current) return;
    if (subExpired) {
      handleRenewClick();
      return;
    }
    startingRef.current = true;
    const mic = mode === "mic";
    setCaptureMode(mode);
    setCaptureStarting(true);
    const captureSession = ++captureSessionRef.current;
    transcriptEpochRef.current++;
    transcriptionQueueRef.current = Promise.resolve();
    lastAnsweredRef.current = transcriptRef.current;
    autoAnswerPendingRef.current = null;
    let system;
    try {
      if (mic && typeof desktop?.requestMicAccess === "function") {
        await desktop.requestMicAccess();
      }
      if (!mic && useDeviceInput && !/\.monitor$/.test(desktop.audioSource)) {
        throw new Error("System audio monitor is unavailable. Check the default output device and restart TechPrep.");
      }
      system = mic
        ? await captureMicrophone(navigator.mediaDevices, useDeviceInput, () => captureSession === captureSessionRef.current)
        : await captureSystemAudio(navigator.mediaDevices, useDeviceInput);
      if (captureSession !== captureSessionRef.current) {
        system.getTracks().forEach((track) => track.stop());
        return;
      }
      if (!system.getAudioTracks().length) throw new Error(mic ? "No microphone audio available." : "No system audio was shared.");
      system.getVideoTracks().forEach((track) => { track.enabled = false; });
      sourceStreamsRef.current = [system];
      const audioTracks = system.getAudioTracks();
      streamRef.current = new MediaStream(audioTracks);
      audioTracks.forEach((track) => {
        track.onended = () => {
          stopListening();
          setStatus(mic ? "Microphone disconnected. Reconnect it and select Mic." : "Audio source ended. Check the meeting's speaker output and restart Listen.");
        };
      });
      audioCtxRef.current = new AudioContext();
      await audioCtxRef.current.resume();
      if (captureSession !== captureSessionRef.current) return;

      const destination = audioCtxRef.current.createMediaStreamDestination();
      const analyser = audioCtxRef.current.createAnalyser();
      analyser.fftSize = 2048;
      const source = audioCtxRef.current.createMediaStreamSource(system);
      const highpass = audioCtxRef.current.createBiquadFilter();
      highpass.type = "highpass";
      highpass.frequency.value = 80;
      source.connect(highpass);
      highpass.connect(destination);
      highpass.connect(analyser);

      stopRecorderRef.current = startChunkRecorder({
        stream: destination.stream,
        analyser,
        pauseMs: 1200,
        onCycleStart: () => transcriptEpochRef.current,
        onChunk: (blob, chunkEpoch, flushedOnQuiet) => {
          if (captureSession === captureSessionRef.current) sendChunk(blob, chunkEpoch, flushedOnQuiet, captureSession);
        },
        onActivity: () => { activityVersionRef.current++; },
        onPause: () => queueAutoAnswer(captureSession),
        onSilence: () => {
          if (captureSession === captureSessionRef.current && streamRef.current) {
            setStatus(mic ? "No voice detected. Check that your microphone is not muted." : desktop?.platform === "win32"
              ? "No system audio detected. Set the meeting speaker to the Windows default output and restart Listen."
              : "No shared audio detected. Check the selected audio source and restart Listen.");
          }
        },
        onError: (error) => {
          stopListening();
          setStatus("Audio recording failed: " + error.message);
        },
      });
      if (!streamRef.current) {
        stopRecorderRef.current?.();
        stopRecorderRef.current = null;
        return;
      }
      setListening(true);
      setControlsExpanded(false);
      setMenuOpen(false);
      setStatus(mic ? "Microphone on. Ask your question." : "Listening…");
    } catch (e) {
      system?.getTracks().forEach((track) => track.stop());
      if (captureSession !== captureSessionRef.current) return;
      // Logged via console.error so it lands in the desktop app's persistent log file
      // (desktop/main.js forwards renderer console output there) for support/debugging.
      console.error("startListening failed:", e);
      stopListening();
      setStatus("Capture failed: " + e.message);
    } finally {
      startingRef.current = false;
      setCaptureStarting(false);
    }
  }

  function stopListening() {
    const wasStarting = startingRef.current;
    if (wasStarting) captureSessionRef.current++;
    autoAnswerPendingRef.current = null;
    stopRecorderRef.current?.();
    stopRecorderRef.current = null;
    sourceStreamsRef.current.forEach((stream) => stream.getTracks().forEach((track) => {
      track.onended = null;
      track.stop();
    }));
    sourceStreamsRef.current = [];
    streamRef.current = null;
    audioCtxRef.current?.close();
    audioCtxRef.current = null;
    setListening(false);
    setStatus(wasStarting ? "Capture cancelled. Close any sharing dialog before restarting." : "Stopped.");
  }

  async function getAnswer(autoTranscript = null) {
    if (busyRef.current) return;
    if (subExpired) {
      handleRenewClick();
      return;
    }
    const requestedTranscript = autoTranscript ?? transcriptRef.current;
    const requestedQuestion = autoTranscript === null ? manualQ : "";
    const utteranceId = autoTranscript === null
      ? ""
      : `${captureSessionRef.current}:${transcriptEpochRef.current}:${activityVersionRef.current}`;
    const questionSource = requestedQuestion.trim() ? "manual" : "transcript_auto";
    if (!requestedQuestion.trim() && !requestedTranscript.trim()) {
      setStatus("No speech captured yet. Check the meeting's speaker output or type a question.");
      return;
    }
    if (autoTranscript === null) {
      lastAnsweredRef.current = transcriptRef.current;
      autoAnswerPendingRef.current = null;
    }
    busyRef.current = true;
    setBusy(true);
    let answerStarted = false;
    function beginAnswer(nextQuestion) {
      if (answerStarted) return;
      answerStarted = true;
      const prevQ = questionRef.current;
      const prevA = answerRef.current;
      // Ignored speech must not archive or clear the answer the user is still reading.
      setQaLog((log) => (prevQ && prevA ? [...log, { question: prevQ, answer: prevA, timestamp: Date.now() }] : log));
      questionRef.current = nextQuestion;
      answerRef.current = "";
      setQuestion(nextQuestion);
      setAnswer("");
      setStatus("Preparing your answer…");
    }
    try {
      const readChunkWithTimeout = async (reader, controller, timeoutMs, timeoutMessage) => {
        let timeoutId;
        try {
          return await Promise.race([
            reader.read(),
            new Promise((_, reject) => {
              timeoutId = window.setTimeout(() => {
                controller.abort();
                reject(new Error(timeoutMessage));
              }, timeoutMs);
            }),
          ]);
        } finally {
          window.clearTimeout(timeoutId);
        }
      };
      let finalError = null;
      let completedResponse = false;
      for (let attempt = 1; attempt <= ANSWER_MAX_ATTEMPTS && !completedResponse; attempt++) {
        if (attempt > 1) setStatus("Response is slow. Retrying once…");
        const controller = new AbortController();
        let sawAnyEvent = false;
        try {
          const r = await authFetch(`${API}/api/v1/answer`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              question: requestedQuestion, transcript: requestedTranscript,
              resume, job_description: jd, history: historyRef.current,
              session_id: answerSessionIdRef.current, utterance_id: utteranceId, question_source: questionSource,
            }),
            signal: controller.signal,
          }, fetch, localStorage, notifyExpired);
          if (!r.ok) {
            const detail = (await r.json()).detail;
            throw new Error(`HTTP ${r.status}: ${detail}`);
          }
          if (!r.body) throw new Error("Answer stream did not start.");
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let answeredQuestion = "";
          let answeredText = "";
          let completed = false;
          let failed = false;
          let firstChunk = true;
          for (;;) {
            const timeout = firstChunk ? ANSWER_CONNECT_TIMEOUT_MS : ANSWER_STREAM_IDLE_TIMEOUT_MS;
            const timeoutMessage = firstChunk
              ? "Timed out waiting for answer to start."
              : "Timed out while waiting for answer continuation.";
            const { value, done } = await readChunkWithTimeout(reader, controller, timeout, timeoutMessage);
            if (done) break;
            firstChunk = false;
            sawAnyEvent = true;
            buf += dec.decode(value, { stream: true });
            const events = buf.split("\n\n");
            buf = events.pop();
            for (const ev of events) {
              const evName = ev.match(/^event: (.*)$/m)?.[1];
              const data = ev.match(/^data: (.*)$/m)?.[1];
              if (data == null) continue;
              const val = JSON.parse(data);
              if (evName === "question") {
                answeredQuestion = val;
                if (val) beginAnswer(val);
              } else if (evName === "classification") {
                if (val === "IGNORE") setStatus("Non-question ignored. Waiting for an interview question.");
                if (val === "WAIT") setStatus("Waiting for a complete interview question.");
              } else if (evName === "done") completed = true;
              else if (evName === "error") {
                failed = true;
                beginAnswer(answeredQuestion || requestedQuestion);
                setAnswer((a) => a + val);
                setStatus("The answer could not be completed.");
              } else if (!evName) {
                beginAnswer(answeredQuestion || requestedQuestion);
                answeredText += val;
                setAnswer((a) => a + val);
              }
            }
          }
          if (completed && !failed && answeredQuestion && answeredText) {
            historyRef.current = [...historyRef.current, {
              question: answeredQuestion.slice(0, 500),
              answer: answeredText.slice(0, 4000),
            }].slice(-2);
            setStatus("Answer ready.");
          }
          completedResponse = true;
        } catch (attemptError) {
          finalError = attemptError;
          const message = String(attemptError?.message || "");
          const retryable = !sawAnyEvent &&
            attempt < ANSWER_MAX_ATTEMPTS &&
            /timed out|abort|network|fetch/i.test(message);
          if (!retryable) break;
        }
      }
      if (!completedResponse && finalError) throw finalError;
      if (autoTranscript === null) setManualQ("");
    } catch (e) {
      beginAnswer(requestedQuestion);
      setStatus("The answer could not be completed.");
      if (e.message && (e.message.includes("402") || e.message.toLowerCase().includes("subscription"))) {
        setSubExpired(true);
        setAnswer("⚠️ Subscription expired or call allowance used. Please renew access to continue.");
      } else {
        setAnswer("Error: " + e.message);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
      tryAutoAnswer();
    }
  }

  async function captureAndAnswerScreen() {
    if (busyRef.current) return;
    if (subExpired) {
      handleRenewClick();
      return;
    }
    if (!desktop || typeof desktop.captureScreen !== "function") {
      setStatus("Screen capture requires the updated desktop app.");
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setStatus("Capturing screen…");
    let answerStarted = false;
    function beginScreenAnswer() {
      if (answerStarted) return;
      answerStarted = true;
      const prevQ = questionRef.current;
      const prevA = answerRef.current;
      setQaLog((log) => (prevQ && prevA ? [...log, { question: prevQ, answer: prevA, timestamp: Date.now() }] : log));
      questionRef.current = "Screen questions";
      answerRef.current = "";
      setQuestion("Screen questions");
      setAnswer("");
      setStatus("Reading screen & generating answers…");
    }
    try {
      const image = await desktop.captureScreen();
      beginScreenAnswer();
      const r = await authFetch(`${API}/api/v1/screen-answer`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ image, resume, job_description: jd }),
      }, fetch, localStorage, notifyExpired);
      if (!r.ok) {
        const detail = (await r.json().catch(() => ({}))).detail;
        throw new Error(`HTTP ${r.status}: ${detail || r.statusText}`);
      }
      if (!r.body) throw new Error("Answer stream did not start.");
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      let failed = false;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const events = buf.split("\n\n");
        buf = events.pop();
        for (const ev of events) {
          const evName = ev.match(/^event: (.*)$/m)?.[1];
          const data = ev.match(/^data: (.*)$/m)?.[1];
          if (data == null) continue;
          const val = JSON.parse(data);
          if (evName === "question" && val) setQuestion(val);
          else if (evName === "error") {
            failed = true;
            setAnswer((a) => a + val);
            setStatus("Could not read screen questions.");
          } else if (!evName) {
            setAnswer((a) => a + val);
          }
        }
      }
      if (!failed) setStatus("Screen answers ready.");
    } catch (e) {
      beginScreenAnswer();
      setStatus("Could not read screen.");
      if (e.message && (e.message.includes("402") || e.message.toLowerCase().includes("subscription"))) {
        setSubExpired(true);
        setAnswer("⚠️ Subscription expired or call allowance used. Please renew access to continue.");
      } else {
        setAnswer("Error: " + e.message);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function handleRenewClick() {
    if (desktop && typeof desktop.openExternal === "function") {
      const publicOrigin = window.location.origin;
      desktop.openExternal(`${publicOrigin}/?renew=1`);
    } else {
      setShowPricingModal(true);
    }
  }

  const chips = (() => {
    const words = transcript.trim().split(/\s+/).filter(Boolean).slice(-12);
    const out = [];
    for (let i = 0; i < words.length; i += 3) out.push(words.slice(i, i + 3).join(" "));
    return out;
  })();
  const sourceHint = desktop?.platform === "win32"
    ? "Records system sound playing through the Windows default output, including Teams and Google Meet. Your microphone is not recorded."
    : desktop?.platform === "darwin"
      ? "Captures desktop audio on macOS when your system route permits loopback."
      : !desktop
        ? "The browser requires a screen/tab picker: choose the meeting tab and enable tab audio."
        : "Captures the configured audio source for transcription.";
  const answerFocused = listening && !controlsExpanded;
  const capturing = listening || captureStarting;
  const systemActive = capturing && captureMode === "system";
  const micActive = capturing && captureMode === "mic";

  const panel = (
    <main className={`hud${desktop ? " hud-desktop" : ""}`} style={{ "--hud-opacity": opacity }}>
      {!answerFocused && (
      <div className={`hud-bar hud-controls-primary${desktop ? " hud-drag" : ""}`}>
        <button className={`hud-pill hud-listen${systemActive ? " on" : ""}`} disabled={micActive}
          onClick={systemActive ? stopListening : () => startListening("system")}
          title={hoverTitle(systemActive ? "Stop system audio" : "Listen to meeting audio")}>
          <span className={`hud-dot${systemActive ? " live" : ""}`} />
          {systemActive ? (listening ? "Stop" : "Cancel") : "Listen"}
        </button>
        {desktop && <button className={`hud-pill${micActive ? " on" : ""}`} disabled={systemActive}
          aria-pressed={micActive} title={hoverTitle("Use your microphone to ask a question")}
          onClick={micActive ? stopListening : () => startListening("mic")}>
          {micActive ? (listening ? "Stop mic" : "Cancel mic") : "Mic"}
        </button>}
        <button className="hud-pill" onClick={clearWorkspace} title={hoverTitle("Clear transcript, question, and answers")}>Clear</button>
        {desktop?.captureScreen && <button className="hud-pill" disabled={busy} onClick={captureAndAnswerScreen}
          title={hoverTitle("Capture screen and answer visible questions")}>Read screen</button>}
        <button className="hud-pill" onClick={() => setShowHistoryModal(true)} title={hoverTitle("Interview Question History & Prep")}>
          <Icon name="history" size={16} /> History
        </button>
        <span className="hud-spacer" />
        <button
          className="hud-pill hud-profile-pill"
          onClick={openProfile}
          title={hoverTitle("Account Profile & Credits")}
        >
          <span className="hud-profile-dot" style={{ background: subscription ? "#4ade80" : "#f87171" }} />
          <span>{currentUser || "Profile"}</span>
          <span className="hud-plan-tag">{subscription ? subscription.plan_name.split(" ")[0] : "Free"}</span>
        </button>
        <button className="hud-icon" onClick={() => setMenuOpen((v) => !v)} aria-label="Quick Settings" title={hoverTitle("Quick Settings")} aria-expanded={menuOpen}>⋮</button>
        {listening && (
          <button onClick={() => { setControlsExpanded(false); setMenuOpen(false); }}>Hide controls</button>
        )}
        {desktop ? (
          <>
            <button className="hud-icon" onClick={() => desktop.minimize()} aria-label="Minimize" title={hoverTitle("Minimize")}>–</button>
            <button className="hud-pill hud-end" onClick={() => desktop.close()} title={hoverTitle("Close")}>End</button>
          </>
        ) : null}
      </div>
      )}

      {!desktop && (
        <section className="hud-card" style={{ borderColor: "rgba(245, 158, 11, 0.4)", background: "rgba(245, 158, 11, 0.08)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <span style={{ fontSize: 18 }}>🛡️</span>
            <strong style={{ color: "#fbbf24", fontSize: 14 }}>Screen Share Protection Notice</strong>
          </div>
          <p style={{ margin: "0 0 8px", fontSize: 13, color: "#cbd5e1", lineHeight: 1.5 }}>
            Web browsers <strong>cannot</strong> hide from screen sharing (Zoom, Teams, Google Meet). To prevent interviewers from seeing this window, please download and use the <strong>TechPrep Desktop App</strong> below.
          </p>
        </section>
      )}

      {!desktop && <DesktopDownload localNetwork={localNetwork} storeUrl={storeUrl} />}

      {!subExpired && lowCalls && (
        <div className="hud-sub-low" role="status">
          <span style={{ fontSize: 13, color: "#fde68a" }}>
            ⚠️ <strong>Only {lowCalls.remaining} of {lowCalls.total} calls left.</strong> Renew soon so your next interview is not interrupted.
          </span>
          <button type="button" className="hud-renew-btn" onClick={handleRenewClick}>
            Renew Plan
          </button>
        </div>
      )}

      {!subExpired && timeWarning && (
        <div className="hud-sub-low" role="status">
          <span style={{ fontSize: 13, color: "#fde68a" }}>
            ⏳ <strong>Only {timeWarning.minutes} min{timeWarning.minutes === 1 ? "" : "s"} left in this call.</strong> Renew now to avoid losing AI answers mid-interview.
          </span>
          <button type="button" className="hud-renew-btn" onClick={handleRenewClick}>
            Renew Plan
          </button>
        </div>
      )}

      {subExpired && (
        <div className="hud-sub-expired">
          <span style={{ fontSize: 13, color: "#fecaca" }}>
            ⚠️ <strong>Subscription inactive or calls exhausted.</strong> Renew to enable AI answers &amp; transcription.
          </span>
          <button type="button" className="hud-renew-btn" onClick={handleRenewClick}>
            Renew Plan
          </button>
        </div>
      )}

      {showPricingModal && (
        <SubscriptionPricing
          currentSubscription={subscription}
          allowQrUpload={isAdmin}
          onClose={() => setShowPricingModal(false)}
          onPaymentSuccess={() => {
            setShowPricingModal(false);
            setSubExpired(false);
            fetchSubscriptionStatus(API, fetch, localStorage, notifyExpired)
              .then((d) => { setSubscription(d.subscription); setTokenUsage(d.token_usage); })
              .catch(() => {});
          }}
        />
      )}

      {showProfileModal && (
        <UserProfileModal
          user={currentUser}
          isAdmin={isAdmin}
          subscription={subscription}
          tokenUsage={tokenUsage}
          profileLoading={profileLoading}
          profileError={profileError}
          onClose={() => setShowProfileModal(false)}
          onOpenPricing={() => {
            setShowProfileModal(false);
            setShowPricingModal(true);
          }}
          onSignOut={onSignOut}
          storeUrl={storeUrl}
          localNetwork={localNetwork}
          desktop={desktop}
          resume={resume}
          setResume={setResume}
          jd={jd}
          setJd={setJd}
          onSaveProfile={saveProfileContext}
          opacity={opacity}
          setOpacity={setOpacity}
          onTop={onTop}
          setOnTop={setOnTop}
          captureProtection={captureProtection}
          capturePending={capturePending}
          captureError={captureError}
          requestCaptureProtection={requestCaptureProtection}
        />
      )}

      <div className="hud-bar hud-chips hud-controls-secondary">
        <span className={`hud-eq${listening ? " live" : ""}`} aria-hidden>▮▮▮</span>
        {chips.length
          ? chips.map((c, i) => <span key={i} className="hud-chip">{c}</span>)
          : <span className="hud-muted">{status || "Live transcript will appear here…"}</span>}
      </div>

      {menuOpen && !answerFocused && (
        <section className="hud-card hud-menu hud-controls-menu">
          <p className="hud-muted" style={{ marginTop: 0 }}>{sourceHint}</p>
          {useDeviceInput && (
            <p className="hud-muted" title={hoverTitle("Set by the desktop app. Restart it after changing your output device.")}>
              Audio source: {/\.monitor$/.test(desktop.audioSource) ? "🔊 system audio" : "unavailable"} ({desktop.audioSource})
            </p>
          )}
          <label className="hud-row">👁 Background opacity
            <input type="range" min={MIN_HUD_OPACITY} max="1" step="0.05" value={opacity} onChange={(e) => setOpacity(e.target.value)} />
          </label>
          {desktop && (
            <label className="hud-row">
              <input type="checkbox" checked={onTop} onChange={(e) => setOnTop(e.target.checked)} /> 📌 Always on top
            </label>
          )}
          {desktop && (
            <CaptureProtectionSettings state={captureProtection} pending={capturePending} error={captureError}
              onRequest={requestCaptureProtection} cardStyle={{}} rowStyle={s.row} buttonStyle={{}} />
          )}
          <details>
            <summary>Profile (resume &amp; job description — saved locally)</summary>
            <textarea rows={4} placeholder="Paste your resume…" value={resume} onChange={(e) => setResume(e.target.value)} />
            <ResumeUploadButton onExtracted={setResume} style={{ margin: "6px 0" }} />
            <textarea rows={3} placeholder="Paste the job description…" value={jd} onChange={(e) => setJd(e.target.value)} />
          </details>
          <a href="/privacy/" target="_blank" rel="noopener noreferrer" style={{ color: "#95c8ff", fontSize: 13, marginRight: 12 }}>Privacy policy</a>
          <button className="hud-pill" onClick={() => setShowFeedback(true)}>💬 Send feedback</button>
          <button className="hud-pill" onClick={onSignOut}>Sign out</button>
        </section>
      )}

      {showFeedback && <FeedbackModal onClose={() => setShowFeedback(false)} />}
      {ratingPopup && (
        <RatingPopup
          context={ratingPopup}
          onClose={closeRatingPopup}
          onSubmitted={() => localStorage.setItem(`techprep_rated_${ratingPopup}`, "1")}
        />
      )}
      {showProfileOnboarding && (
        <ProfileOnboarding
          resume={resume}
          setResume={setResume}
          jd={jd}
          setJd={setJd}
          onSaveProfile={saveProfileContext}
          onClose={() => setShowProfileOnboarding(false)}
        />
      )}

      <section className="hud-card hud-qa">
        {answerFocused && (
          <div className={`hud-focus-controls${desktop ? " hud-drag" : ""}`}>
            <span className="hud-focus-label"><span className="hud-dot live" /> {micActive ? "Microphone on" : "Listening"}</span>
            <span className="hud-spacer" />
            <div className="hud-focus-actions">
              <button className="hud-listen on" onClick={stopListening}>Stop</button>
              <button onClick={() => setControlsExpanded(true)} aria-expanded={false}><Icon name="settings" size={15} /> Show controls</button>
              {desktop && (
                <>
                  <button className="hud-icon" onClick={() => desktop.minimize()} aria-label="Minimize">–</button>
                  <button className="hud-end" onClick={() => desktop.close()}>End</button>
                </>
              )}
            </div>
          </div>
        )}
        <form className="hud-question-form" onSubmit={(event) => { event.preventDefault(); getAnswer(); }}>
          <input
            aria-label="Question"
            placeholder="Type a question, or let meeting audio ask it…"
            value={manualQ}
            onChange={(e) => setManualQ(e.target.value)}
          />
          <button type="submit" className="hud-pill hud-answer-btn" disabled={busy || (!manualQ.trim() && !transcript.trim())}>
            {busy ? "Thinking…" : "Answer"} <kbd>↵</kbd>
          </button>
        </form>

        <div className="hud-answer-scroll" ref={answerScrollRef} onScroll={trackAnswerScroll}>
        {/* All prior questions and answers kept throughout this session (scrollable) */}
        {qaLog.map((pair, i) => (
          <div key={i} className="hud-qa-pair hud-qa-pair--archived">
            <div className="hud-qa-header">
              <span className="hud-qa-badge">Question {String(i + 1).padStart(2, "0")}</span>
              {pair.timestamp && (
                <span className="hud-qa-time">
                  {new Date(pair.timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
            <p className="hud-q">{pair.question}</p>
            <div className="hud-a">
              <div className="hud-answer-label">Answer</div>
              <AnswerContent text={pair.answer} />
            </div>
          </div>
        ))}

        {/* Current in-progress or latest question */}
        {(question || answer) && (
          <div className="hud-qa-pair hud-qa-pair--live">
            <div className="hud-qa-header">
              <span className="hud-qa-badge hud-qa-badge--live">Question {String(qaLog.length + 1).padStart(2, "0")}</span>
              <span className="hud-answer-state">{busy ? "Working…" : "Latest answer"}</span>
            </div>
            {question && <p className="hud-q">{question}</p>}
            {(answer || busy) && (
              <div className="hud-a">
                <div className="hud-answer-label">Answer</div>
                {answer ? (
                  <AnswerContent text={answer} />
                ) : (
                  <p className="hud-muted">Thinking and preparing your answer…</p>
                )}
              </div>
            )}
          </div>
        )}

        {!qaLog.length && !question && !answer && (
          <div className="hud-empty">
            <p>{busy ? "Checking the question…" : "Answers appear here. All interview questions and answers are kept visible and scrollable throughout your session."}</p>
          </div>
        )}

        {/* Floating jump to latest answer button when user scrolls up to review earlier questions */}
        {!followAnswer && (qaLog.length > 0 || answer) && (
          <button className="hud-scroll-down-btn" onClick={scrollToBottom} title={hoverTitle("Scroll to latest question")}>
            ⬇ Jump to latest answer
          </button>
        )}
        </div>
        <div className="hud-session-footer">
          <p className="hud-muted hud-status" role="status">{status || "Ready when you are."}</p>
          {(qaLog.length > 0 || question || answer) && (
            <button type="button" className="hud-session-end" onClick={handleEndSession}
              title={hoverTitle("Clear desktop session. Saved questions remain in your history.")}>
              <Icon name="history" size={14} /> End Session ({qaLog.length + (question || answer ? 1 : 0)})
            </button>
          )}
        </div>
      </section>

      {showHistoryModal && (
        <div style={s.modalOverlay} onClick={() => setShowHistoryModal(false)}>
          <div style={s.modalCard} onClick={(e) => e.stopPropagation()}>
            <InterviewHistory inModal={true} onClose={() => setShowHistoryModal(false)} />
          </div>
        </div>
      )}
    </main>
  );

  return panel;
}

const s = {
  page: { fontFamily: "system-ui, sans-serif", maxWidth: 900, margin: "0 auto", padding: 16, color: "#0f172a" },
  header: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12, gap: 8 },
  drag: { WebkitAppRegion: "drag", userSelect: "none", cursor: "move", marginBottom: 8 },
  noDrag: { WebkitAppRegion: "no-drag" },
  winBtn: { border: 0, background: "transparent", fontSize: 16, cursor: "pointer", padding: "0 4px" },
  row: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" },
  btn: { padding: "8px 14px", border: 0, borderRadius: 8, background: "#2563eb", color: "#fff", cursor: "pointer" },
  input: { padding: 8, borderRadius: 8, border: "1px solid #cbd5e1" },
  ta: { width: "100%", marginTop: 8, padding: 8, borderRadius: 8, border: "1px solid #cbd5e1", boxSizing: "border-box" },
  transcript: { marginTop: 8, maxHeight: 140, overflowY: "auto", background: "#f8fafc", padding: 8, borderRadius: 8, fontSize: 14 },
  answer: { whiteSpace: "pre-wrap", fontFamily: "inherit", fontSize: 16, lineHeight: 1.5, margin: 0 },
  modalOverlay: {
    position: "fixed",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    background: "rgba(0, 0, 0, 0.75)",
    backdropFilter: "blur(6px)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 9999,
    padding: 16,
  },
  modalCard: {
    width: "100%",
    maxWidth: 720,
    background: "#0d1322",
    border: "1px solid rgba(255, 255, 255, 0.12)",
    borderRadius: 14,
    padding: 20,
    boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.7)",
  },
};
