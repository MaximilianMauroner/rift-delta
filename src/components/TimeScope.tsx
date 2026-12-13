import { periodLabel } from './periodFormat'
import { Button } from './ui/button'
import { Select } from './ui/select'
import './timeScope.css'

export type PeriodOption = { value: string; reason?: string }

export function TimeScope({ options, value, onChange }: {
  options: PeriodOption[]
  value: string
  onChange: (value: string) => void
}) {
  const periods = options.filter(option => option.value.endsWith('d'))
  const patches = options.filter(option => !option.value.endsWith('d'))
  const selected = patches.some(patch => patch.value === value)
  return <div className="time-scope" role="group" aria-label="Time period">
    {periods.map(period => <Button key={period.value} variant="tab" disabled={Boolean(period.reason)}
      aria-pressed={value === period.value} onClick={() => onChange(period.value)}>
      {periodLabel(period.value)}
    </Button>)}
    <Select aria-label="Patch" data-active={selected} disabled={!patches.length}
      value={selected ? value : ''} onChange={event => onChange(event.target.value)}>
      <option value="" disabled>Patch</option>
      {patches.map(patch => <option key={patch.value} disabled={Boolean(patch.reason)} value={patch.value}>
        {periodLabel(patch.value)}{patch.reason && patch.value !== value && ' · ' + patch.reason}
      </option>)}
    </Select>
  </div>
}
