'use client'

/** `/manage/modules/install/{slug}/{version}`: the settings one release needs, then install it. */

import { useRouter } from 'next/navigation'
import { useRef, useState } from 'react'
import type { ModuleRelease } from '../lib/api-types'
import { installModule } from '../lib/module-actions'
import { CARD, ConfirmWithPassword, Field, ModulesPage, Text } from './ModuleFormParts'

export function ModuleInstallScreen({
  name,
  release,
  teamId,
}: {
  name: string
  release: ModuleRelease
  teamId: string
}) {
  const router = useRouter()
  const [settings, setSettings] = useState<Record<string, string>>({})
  const [allowTriage, setAllowTriage] = useState(false)
  const installId = useRef<string | undefined>(undefined)
  const complete =
    release.settings.every((s) => !s.required || (settings[s.name] ?? '').trim() !== '') &&
    (!release.canTriage || allowTriage)

  return (
    <ModulesPage back={{ href: '/manage/modules', label: 'Modules' }} title={`Install ${name}`}>
      <Text>
        Version {release.version}. Helpthread creates a project for it in your Vercel team {teamId},
        deploys it, and checks it before sending it anything. This usually takes a few minutes.
      </Text>
      <section style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 14 }}>
        {release.settings.map((setting) => (
          <Field
            key={setting.name}
            id={`setting-${setting.name}`}
            label={setting.required ? setting.name : `${setting.name} (optional)`}
            hint={setting.description}
            secret={setting.sensitive}
            value={settings[setting.name] ?? ''}
            onChange={(value) => setSettings((all) => ({ ...all, [setting.name]: value }))}
          />
        ))}
        {release.settings.length > 0 && (
          <Text>
            These are stored in the module&rsquo;s Vercel project. Helpthread can&rsquo;t show them
            to you again.
          </Text>
        )}
        {release.canTriage && (
          <label style={{ display: 'flex', gap: 8, fontSize: 13, color: 'var(--ht-ink)' }}>
            <input
              type="checkbox"
              checked={allowTriage}
              onChange={(event) => setAllowTriage(event.target.checked)}
            />
            Allow this module to change tags and status on conversations
          </label>
        )}
        <ConfirmWithPassword
          id="install-password"
          action="Install"
          pendingLabel="Starting…"
          ready={complete}
          onConfirm={async (password) => {
            const result = await installModule(password, {
              slug: release.module,
              version: release.version,
              teamId,
              settings,
              allowTriage,
            })
            installId.current = result.installId
            return result
          }}
          onDone={() => router.push(`/manage/modules/installs/${installId.current}`)}
        />
      </section>
    </ModulesPage>
  )
}
