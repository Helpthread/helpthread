import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { ModulesScreen } from '../../../components/ModulesScreen'
import { getMe, getModuleSetup, listCatalogModules, listModuleInstalls } from '../../../lib/api'

export const metadata: Metadata = {
  title: 'Modules — Helpthread',
}

/** `/manage/modules` — admin only. The engine enforces that too; a non-admin is sent to the Inbox rather than shown its 403. */
export default async function ModulesPage() {
  const me = await getMe()
  if (me.role !== 'admin') redirect('/inbox/open')

  const setup = await getModuleSetup()
  const [installs, catalog] = setup.available
    ? await Promise.all([listModuleInstalls(), listCatalogModules().catch(() => null)])
    : [[], null]
  return <ModulesScreen setup={setup} installs={installs} catalog={catalog} />
}
