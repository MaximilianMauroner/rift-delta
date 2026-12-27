import { mock } from 'node:test'

mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-12T12:00:00Z') })
