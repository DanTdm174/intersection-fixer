import { answer, type Answer, type Task } from './worker'

self.onmessage = (e: MessageEvent<Task>) => {
  try {
    for (const a of answer(e.data)) self.postMessage(a)
  } catch (err) {
    self.postMessage({ kind: 'failed', message: (err as Error).message } satisfies Answer)
  }
}
