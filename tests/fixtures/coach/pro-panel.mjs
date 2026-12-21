// Isolate the real panel from the unrelated public rankings snapshot. Only the
// game is a fixture. The panel must obtain a grade from the local gateway.
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ProDraftGradePanel } from '../../../src/views/matches/ProDraftGradePanel.tsx'

const game = {
  id: 'local-game', seriesId: 'local-series', gameNumber: 1, patch: '16.24',
  teamA: { id: 'blue', name: 'T1' }, teamB: { id: 'red', name: 'Gen.G' },
  picks: {
    teamA: ['Jax', 'Vi', 'Ahri', 'Kaisa', 'Rell'],
    teamB: ['Gnar', 'Sejuani', 'Orianna', 'Varus', 'Lux'],
  },
}
createRoot(document.getElementById('panel')).render(createElement(ProDraftGradePanel, { game, series: [game] }))
