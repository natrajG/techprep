export function captureSystemAudio(mediaDevices, useDeviceInput) {
  return useDeviceInput
    ? mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    })
    : mediaDevices.getDisplayMedia({ audio: true, video: true });
}

export async function captureMicrophone(mediaDevices, monitorIsDefault = false, isCurrent = () => true) {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (!monitorIsDefault) return mediaDevices.getUserMedia({ audio, video: false });
  // Linux Listen routes the default PulseAudio input to a monitor. Request an explicit mic instead.
  const physical = devices => devices.find(d => d.kind === "audioinput" && d.deviceId &&
    !["default", "communications"].includes(d.deviceId) && d.label &&
    !/monitor|loopback|stereo mix/i.test(d.label));
  let devices = await mediaDevices.enumerateDevices();
  if (isCurrent() && !physical(devices) && devices.some(d => d.kind === "audioinput" && !d.label)) {
    const permission = await mediaDevices.getUserMedia({ audio: true, video: false });
    try { devices = await mediaDevices.enumerateDevices(); }
    finally { permission.getTracks().forEach(track => track.stop()); }
  }
  if (!isCurrent()) throw new Error("Microphone capture cancelled.");
  const input = physical(devices);
  if (!input) throw new Error("No microphone input found. Connect a microphone and allow microphone access.");
  return mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: input.deviceId } }, video: false });
}

export function startChunkRecorder({
  stream, analyser, onChunk, onSilence, onError,
  onActivity = () => {}, onPause = () => {},
  onCycleStart = () => undefined,
  chunkMs = 6000, silencePeak = 0.003, pauseMs = 1800, flushMs = 700,
  Recorder = MediaRecorder,
  schedule = setTimeout, cancel = clearTimeout,
  repeat = setInterval, cancelRepeat = clearInterval,
  now = Date.now,
}) {
  let active = true;
  let recorder;
  let timer;
  let meter;
  let silentChunks = 0;
  let lastActivity = null;

  function recordCycle() {
    if (!active) return;
    try {
      recorder = new Recorder(stream, { mimeType: "audio/webm" });
      const current = recorder;
      const parts = [];
      const samples = new Float32Array(analyser.fftSize);
      const cycleTag = onCycleStart();
      let peak = 0;
      let paused = false;
      let flushedOnQuiet = false;

      current.ondataavailable = (event) => {
        if (event.data.size) parts.push(event.data);
      };
      current.onstop = () => {
        cancelRepeat(meter);
        cancel(timer);
        if (parts.length && peak > silencePeak) {
          silentChunks = 0;
          onChunk(new Blob(parts, { type: "audio/webm" }), cycleTag, flushedOnQuiet);
        } else if (active && ++silentChunks >= 2) {
          onSilence();
        }
        if (paused && active) {
          lastActivity = null;
          onPause();
        }
        recordCycle();
      };
      current.onerror = (event) => {
        active = false;
        cancelRepeat(meter);
        cancel(timer);
        onError(event.error || new Error("Audio recorder failed"));
      };
      current.start();
      meter = repeat(() => {
        analyser.getFloatTimeDomainData(samples);
        let framePeak = 0;
        for (const value of samples) framePeak = Math.max(framePeak, Math.abs(value));
        peak = Math.max(peak, framePeak);
        if (framePeak > silencePeak) {
          lastActivity = now();
          onActivity();
        } else if (lastActivity !== null && !paused && now() - lastActivity >= pauseMs) {
          paused = true;
          if (current.state === "recording") current.stop();
        } else if (peak > silencePeak && lastActivity !== null && now() - lastActivity >= flushMs) {
          // Upload the speech while the next cycle still listens for a continuation.
          flushedOnQuiet = true;
          if (current.state === "recording") current.stop();
        }
      }, 100);
      timer = schedule(() => {
        if (current.state === "recording") current.stop();
      }, chunkMs);
    } catch (error) {
      active = false;
      cancelRepeat(meter);
      cancel(timer);
      onError(error);
    }
  }

  recordCycle();
  return () => {
    active = false;
    cancel(timer);
    if (recorder?.state === "recording") recorder.stop();
  };
}
