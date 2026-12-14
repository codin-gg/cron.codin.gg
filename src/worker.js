// Dumb external metronome for cron.codin.gg (Cloudflare Workers Cron Trigger).
// Fires workflow_dispatch on codin-gg/cron.codin.gg every 5 minutes using a single
// repo-scoped token (CRON_PING_TOKEN -> Actions: Read and write on cron.codin.gg only).

export async function triggerBrainDispatch (env = {}, fetchImpl = globalThis.fetch) {
  const token = env.CRON_PING_TOKEN
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('Missing CRON_PING_TOKEN secret in Worker environment')
  }

  const owner = encodeURIComponent(env.GH_OWNER || 'codin-gg')
  const repo = encodeURIComponent(env.GH_REPO || 'cron.codin.gg')
  const workflow = encodeURIComponent(env.GH_WORKFLOW || 'deploy.yml')
  const ref = env.GH_REF || 'main'

  const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflow}/dispatches`
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token.trim()}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (compatible; cron.codin.gg-metronome/1.0; +https://cron.codin.gg)'
    },
    body: JSON.stringify({ ref })
  })

  if (res.status !== 204) {
    const detail = (await res.text()).slice(0, 300)
    console.error(`cron.codin.gg metronome received HTTP ${res.status}: ${detail}`)
    return { ok: false, status: res.status, detail }
  }

  return { ok: true, status: 204 }
}

export default {
  async scheduled (_controller, env, ctx) {
    const promise = triggerBrainDispatch(env)
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise)
    }
    return promise
  }
}
