import type { Metadata } from 'next'
import { notFound, redirect } from 'next/navigation'
import { ModulesPage, Text } from '../../../../../../components/ModuleFormParts'
import { ModuleInstallScreen } from '../../../../../../components/ModuleInstallScreen'
import {
  ApiError,
  getMe,
  getModuleRelease,
  getModuleSetup,
  listCatalogModules,
} from '../../../../../../lib/api'

export const metadata: Metadata = {
  title: 'Install a module — Helpthread',
}

/** `/manage/modules/install/{slug}/{version}` — admin only. Loading it downloads and checks the release, so a release that can't be installed says so here. */
export default async function InstallModulePage({
  params,
}: {
  params: Promise<{ slug: string; version: string }>
}) {
  const { slug, version } = await params
  const me = await getMe()
  if (me.role !== 'admin') redirect('/inbox/open')

  try {
    const [setup, release, catalog] = await Promise.all([
      getModuleSetup(),
      getModuleRelease(slug, version),
      listCatalogModules().catch(() => []),
    ])
    const name = catalog.find((m) => m.slug === slug)?.name ?? slug
    if (setup.hosting === null) redirect('/manage/modules')
    return <ModuleInstallScreen name={name} release={release} teamId={setup.hosting.teamId} />
  } catch (error) {
    if (!(error instanceof ApiError) || error.status === 401) throw error
    if (error.status === 404) notFound()
    return (
      <ModulesPage back={{ href: '/manage/modules', label: 'Modules' }} title="Can’t install this">
        <Text tone="critical">{error.message}</Text>
      </ModulesPage>
    )
  }
}
