/**
 * Coalesce consecutive `message-delta` relay/buffer events for the same message ID
 * without dropping incremental `{ append, baseLen }` text chunks.
 */
export function coalesceMessageDeltaEvent(prevEv, nextEv, fallbackFullText = '') {
  const nextPayload = nextEv?.payload;
  const prevPayload = prevEv?.payload;
  if (!nextPayload || typeof nextPayload !== 'object') return nextEv;
  if (typeof nextPayload.text === 'string') {
    return nextEv;
  }
  if (!prevPayload || typeof prevPayload !== 'object') {
    return nextEv;
  }
  if (typeof prevPayload.text === 'string' && typeof nextPayload.append === 'string') {
    if (nextPayload.baseLen === undefined || Number(nextPayload.baseLen) === prevPayload.text.length) {
      const mergedPayload = { ...nextPayload, text: prevPayload.text + nextPayload.append };
      delete mergedPayload.append;
      delete mergedPayload.baseLen;
      return { ...nextEv, payload: mergedPayload };
    }
  }
  if (
    typeof prevPayload.append === 'string'
    && typeof nextPayload.append === 'string'
    && Number(prevPayload.baseLen) + prevPayload.append.length === Number(nextPayload.baseLen)
  ) {
    return {
      ...nextEv,
      payload: {
        ...nextPayload,
        append: prevPayload.append + nextPayload.append,
        baseLen: prevPayload.baseLen,
      },
    };
  }
  if (typeof fallbackFullText === 'string' && fallbackFullText.length > 0) {
    const mergedPayload = { ...nextPayload, text: fallbackFullText };
    delete mergedPayload.append;
    delete mergedPayload.baseLen;
    return { ...nextEv, payload: mergedPayload };
  }
  return null;
}
