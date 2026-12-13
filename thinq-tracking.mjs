export function observeWash(tracking, status) {
  if (!tracking || tracking.completed) return tracking;
  const sawRun = tracking.sawRun || status.running;
  const sawDrying = tracking.sawDrying || status.drying;
  const combo = tracking.combo || status.combo;
  const completed = sawRun && status.finished && !status.running
    && (!combo || sawDrying || status.dryFinished);
  return {
    ...tracking, sawRun, sawDrying, combo, completed,
    observedStart: tracking.observedStart ?? (status.running ? status.checkedAt : null),
  };
}
