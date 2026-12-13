import { swissOutlook, type OutlookRequest } from './swissOutlook'

self.onmessage = ({ data }: MessageEvent<OutlookRequest>) => {
  try {
    self.postMessage(swissOutlook(data))
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : 'Swiss simulation failed.' })
  }
}
