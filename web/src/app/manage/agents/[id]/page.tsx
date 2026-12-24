import { notFound, redirect } from 'next/navigation'
import { AgentDetailShell } from '../../../../components/AgentDetailShell'
import { AgentProfileScreen } from '../../../../components/AgentProfileScreen'
import { ApiError, getAgent, getMe, listPasskeys } from '../../../../lib/api'

/**
 * `/manage/agents/{id}` — admin for anyone, self for their own (HT-54, spec
 * §6/§7). `GET /agents/{id}` is engine-enforced (admin, or self) — a
 * non-admin trying to view someone ELSE's profile is redirected to their own
 * here rather than ever reaching that 403, matching the team-list page's
 * same "never render an engine 403 as a crash" posture.
 *
 * Moved off `/settings/team/{id}` per the maintainer's 2026-07-18 admin-IA fidelity
 * review (HT-54): Team management is `Manage ▾`-scoped, not a Settings
 * subpage. Renders inside `AgentDetailShell` as the "Profile" section.
 */
export default async function AgentProfilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const me = await getMe()
  if (me.id !== id && me.role !== 'admin') redirect(`/manage/agents/${me.id}`)

  try {
    const [agent, passkeys] = await Promise.all([
      getAgent(id),
      // One section of the page, so a failure to load it must not take the
      // profile down. A 401 still propagates, to reach the re-login redirect.
      listPasskeys(id).catch((error: unknown) => {
        if (error instanceof ApiError && error.status === 401) throw error
        console.error('Could not load the passkeys', error)
        return 'failed' as const
      }),
    ])
    return (
      <AgentDetailShell agentId={id} active="profile" viewerIsAdmin={me.role === 'admin'}>
        {/* Keyed by the Agent id: the client component seeds its form state
            from `agent` on mount only, so a same-route navigation (Agent A →
            Agent B) must remount rather than reuse A's state against B's id. */}
        <AgentProfileScreen key={agent.id} agent={agent} viewer={me} passkeys={passkeys} />
      </AgentDetailShell>
    )
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) notFound()
    throw error
  }
}
