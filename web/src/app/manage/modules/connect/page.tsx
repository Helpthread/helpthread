import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { ModulesConnectScreen } from '../../../../components/ModulesConnectScreen'
import { getMe, getModuleSetup } from '../../../../lib/api'

export const metadata: Metadata = {
  title: 'Set up modules — Helpthread',
}

/** `/manage/modules/connect` — admin only. */
export default async function ModulesConnectPage() {
  const me = await getMe()
  if (me.role !== 'admin') redirect('/inbox/open')

  const setup = await getModuleSetup()
  if (!setup.available) redirect('/manage/modules')
  return <ModulesConnectScreen setup={setup} />
}
