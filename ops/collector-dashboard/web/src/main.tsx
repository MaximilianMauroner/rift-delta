import { createRoot } from 'react-dom/client'
import { QueryClientProvider } from '@tanstack/react-query'
import { client } from './api'
import { RiftDelta } from './RiftDelta'
import './style.css'

const root = document.getElementById('root')!
if (window.parent !== window) {
  const hub = 'https://' + location.hostname
  new ResizeObserver(() => {
    window.parent.postMessage({ type: 'fleet:resize', height: root.offsetHeight }, hub)
  }).observe(root)
  window.addEventListener('message', (event) => {
    if (event.origin !== hub || event.source !== parent || event.data?.type !== 'fleet:theme') return
    document.documentElement.dataset.theme = event.data.theme === 'light' ? 'light' : 'dark'
  })
} else {
  root.className = 'wrap'
}
createRoot(root).render(
  <QueryClientProvider client={client}>
    <RiftDelta />
  </QueryClientProvider>,
)
