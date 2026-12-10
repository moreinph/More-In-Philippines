// What each button asks before it acts. Each opens the confirm dialog; the press is signed
// by the maintainer's key and the monitor hands it to a helper on dev-1.
import { useApp } from './context'
import { extensionSigner, retryRun, signedPost } from '../lib/actions'
import { runAuthor, runTitle, type Any } from '../lib/kinds'
import { dur } from '../lib/format'
import { By } from '../ui/People'

const CANCEL_NOTE = <p>The run will show as <strong>failed</strong>: ngit-ci has no cancelled state. Queued runs are not touched; the next one starts at once.</p>
const QUEUED_NOTE = <p>This run is still <strong>queued</strong>, and the queue cannot be edited, so the cancel waits: the run starts, clones for about a minute, and is stopped as soon as its jobs begin. It then shows as <strong>failed</strong>: ngit-ci has no cancelled state.</p>
export const FULL_SHA = /^[0-9a-f]{40}$/

const RunLine = ({ r }: { r: Any }) => <p><strong>{runTitle(r)}</strong><br />{r.label} · <span className="mono">{r.short || ''}</span><By who={runAuthor(r)} /></p>

export function useActs() {
  const { state, open } = useApp()
  const sign = extensionSigner
  return {
    cancel(r: Any) {
      open({ title: r.state === 'queued' ? 'Cancel this queued run?' : 'Cancel this run?', go: 'Cancel run', danger: true,
        body: () => <><RunLine r={r} />{r.state === 'queued' ? QUEUED_NOTE : CANCEL_NOTE}</>,
        run: async () => { await signedPost('cancel', { run: r.id }, sign); return 'Cancel sent for “' + runTitle(r) + '”.' } })
    },
    cancelAll() {
      const running = (state.ci_board.runners || []).filter((s: Any) => s.run).map((s: Any) => s.run)
      open({ title: running.length === 1 ? 'Cancel the running run?' : 'Cancel all ' + running.length + ' running runs?', go: 'Cancel all running', danger: true,
        body: () => <><ul>{running.map((r: Any) => <li key={r.id}>{r.label}: {runTitle(r)}</li>)}</ul><p>Only runs of repositories you maintain are cancelled.</p>{CANCEL_NOTE}</>,
        run: async () => {
          const res = await signedPost('cancel-all', {}, sign)
          return 'Cancel sent for ' + res.runs.length + ' run' + (res.runs.length === 1 ? '' : 's') + (res.skipped ? '; ' + res.skipped + ' left running (not your repository)' : '') + '.'
        } })
    },
    retry(r: Any) {
      open({ title: 'Retry this run?', go: 'Retry run',
        body: () => <><RunLine r={r} /><p>The coordinator runs the same workflow on the same commit again, as a new run that joins the queue{r.pr ? ' and shows on the pull request' : ''}.
          Only a maintainer of {r.repo || r.label} can retry its runs.</p></>,
        run: async () => { await retryRun(r.id, sign); return 'Retry sent for “' + runTitle(r) + '”; it shows in the queue once the coordinator takes it.' } })
    },
    deployTest(sha: string) {
      const isHead = state.main && state.main.sha === sha
      const d = (state.deploys || []).find((x: Any) => x.sha === sha)
      const subject = isHead ? state.main.subject : d && d.subject
      const typical = state.pipeline && state.pipeline.typical
      const ci = isHead && state.main.ci ? state.main.ci.state : null
      const ciNote = ci && ci !== 'success' ? ({ failure: 'CI failed on this commit.', running: 'CI is still running on this commit.' } as Record<string, string>)[ci] || 'This commit has no green CI result yet.' : null
      open({ title: 'Deploy to the test server?', go: 'Deploy to test',
        body: (ctx) => <>
          <p><span className="mono">{sha.slice(0, 8)}</span>{subject && <> <strong>{subject}</strong></>}</p>
          <p>dev-1 builds this commit and rolls it out exactly as the auto deploy does: database backed up, migrated, then rolled,
            and rolled back if unhealthy{typical ? '; about ' + dur(typical.deploy_secs) : ''}. Unless you tick the box below, it refuses a commit whose CI is not green.</p>
          {!isHead && <p>This is not main's newest commit, so it takes the test server back. The database keeps any newer migrations, and the auto deploy moves forward again only when a new commit lands on main.</p>}
          {ciNote && <p><strong>{ciNote}</strong></p>}
          <label className="check"><input type="checkbox" onChange={(e) => { ctx.skip = e.target.checked }} /> Deploy even if CI isn't green</label>
          <p className="check-note">Skips the CI check for this deploy only. A failed health check still rolls the server back, but the database migrations will already have run.</p>
        </>,
        run: async (ctx) => {
          await signedPost('deploy-test', { sha, skip_ci: !!ctx.skip }, sign)
          return 'Deploy of ' + sha.slice(0, 8) + ' sent' + (ctx.skip ? ', CI check skipped' : '') + '; it shows on the Deploys tab once it starts.'
        } })
    },
    prod(sha: string) {
      const cmds = sha ? prodCommands(sha) : null
      open({ title: 'Deploy to production',
        body: () => <>
          <p>Production is deployed by hand from a maintainer's own computer, never from dev-1, which holds no production key.</p>
          {cmds ? <><p>Run one of these from the repository, signed in to Google Cloud (<code>gcloud auth login</code>). It deploys the commit the test server runs now,{' '}
            <span className="mono">{sha.slice(0, 8)}</span>, asks you to type the production server's name, then backs up, migrates and rolls.</p>
            <label htmlFor="prod-cmd-cached">With local mirror cache (faster after first run)</label>
            <div className="cmd"><input id="prod-cmd-cached" readOnly value={cmds.cached} aria-label="Cached deploy command" />
              <button className="btn" type="button" onClick={(e) => copy('prod-cmd-cached', e.currentTarget)}>Copy</button></div>
            <label htmlFor="prod-cmd">Without cache (fresh clone)</label>
            <div className="cmd"><input id="prod-cmd" readOnly value={cmds.uncached} aria-label="Uncached deploy command" />
              <button className="btn" type="button" onClick={(e) => copy('prod-cmd', e.currentTarget)}>Copy</button></div></>
            : <p>The test server's commit is not known right now, so there is no command to give.</p>}
        </> })
    },
    publish(v: Any) {
      const cmds = publishCommands(v.tag.replace(/^v/, ''))
      const registry = state.releases && state.releases.registry
      open({ title: 'Publish ' + v.tag + ' for firms',
        body: () => <>
          <p><span className="mono">{(v.sha || '').slice(0, 8)}</span>{v.subject && <> <strong>{v.subject}</strong></>}</p>
          <p>Firms' images are published by hand from a maintainer's own computer, never from dev-1, which holds no key to the public registry.</p>
          <p>Run one of these from the repository, signed in to Google Cloud (<code>gcloud auth login</code>), with <code>PUBLIC_AR_HOST</code> and <code>PUBLIC_IMAGES_PUBLISHER_SA</code> in your deploy.env.
            It acts as public-images-publisher, which can only publish.
            It copies the four images{registry && <> to <span className="mono">{registry}</span></>} and builds the setup image.{' '}
            {v.prerelease ? <>This is a pre-release, so <strong>setup:latest</strong> stays where it was.</>
              : <>Last, <strong>setup:latest</strong> moves to it, so every new firm installs {v.tag}.</>}</p>
          <label htmlFor="publish-cmd-cached">With local mirror cache (faster after first run)</label>
          <div className="cmd"><input id="publish-cmd-cached" readOnly value={cmds.cached} aria-label="Cached publish command" />
            <button className="btn" type="button" onClick={(e) => copy('publish-cmd-cached', e.currentTarget)}>Copy</button></div>
          <label htmlFor="publish-cmd">Without cache (fresh clone)</label>
          <div className="cmd"><input id="publish-cmd" readOnly value={cmds.uncached} aria-label="Uncached publish command" />
            <button className="btn" type="button" onClick={(e) => copy('publish-cmd', e.currentTarget)}>Copy</button></div>
        </> })
    },
  }
}

function copy(id: string, btn: HTMLButtonElement) {
  const input = document.getElementById(id) as HTMLInputElement
  const fallback = () => { input.select(); btn.textContent = document.execCommand('copy') ? 'Copied' : 'Select and copy it' }
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(input.value).then(() => { btn.textContent = 'Copied' }, fallback)
  } else {
    fallback()
  }
}

export function prodCommands(sha: string): { cached: string; uncached: string } {
  const uncached = 'webrtc/scripts/deploy/deploy-production.sh ' + sha
  return { cached: 'GITWORKSHOP_CACHE=$HOME/.cache/gitworkshop-mirror ' + uncached, uncached }
}

export function publishCommands(version: string): { cached: string; uncached: string } {
  const uncached = 'webrtc/scripts/standard-setup/publish-images.sh ' + version
  return { cached: 'GITWORKSHOP_CACHE=$HOME/.cache/gitworkshop-mirror ' + uncached, uncached }
}
