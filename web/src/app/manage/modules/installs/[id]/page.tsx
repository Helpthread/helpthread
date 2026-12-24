import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import { ModuleInstallDetailScreen } from '../../../../../components/ModuleInstallDetailScreen'
import {
  ApiError,
  getMe,
  getModuleInstall,
  listAgents,
  listCatalogModules,
} from '../../../../../lib/api'

export const metadata: Metadata = {
  title: 'Module — Helpthread',
}

/** `/manage/modules/installs/{id}` — admin only. */
export default async function ModuleInstallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const me = await getMe()
  if (me.role !== 'admin') redirect('/inbox/open')

  try {
    const [{ install, events }, agents, catalog] = await Promise.all([
      getModuleInstall(id),
      listAgents(),
      listCatalogModules().catch(() => []),
    ])
    const entry = catalog.find((m) => m.slug === install.module)
    return (
      <ModuleInstallDetailScreen
        name={entry?.name ?? install.module}
        latestVersion={entry?.latestVersion ?? null}
        install={install}
        events={events}
        agentNames={Object.fromEntries(agents.map((agent) => [agent.id, agent.name]))}
      />
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    throw error
  }
}
