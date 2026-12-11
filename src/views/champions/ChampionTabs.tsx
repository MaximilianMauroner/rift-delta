import { buttonVariants } from '../../components/ui/button'

export function ChampionTabs({ scaling = false }: { scaling?: boolean }) {
  const tabs = [{ label: 'Overview', href: '/champions', active: !scaling }, { label: 'Scaling', href: '/champions#scaling', active: scaling }]
  return <nav aria-label="Champion views" className="flex gap-2 px-[var(--page-x)] py-2">
    {tabs.map(tab => <a key={tab.href} href={tab.href} aria-current={tab.active ? 'page' : undefined}
      className={buttonVariants({ variant: 'tab', size: 'tab' })}>{tab.label}</a>)}
  </nav>
}
