import { useState } from 'react'

/** GitHub serves every account's avatar at github.com/<login>.png; a failed load just hides it. */
function Avatar({ login, size = 20, src }: { login: string; size?: number; src?: string | null }): JSX.Element {
  const [failed, setFailed] = useState(false)
  if (failed || !login) {
    return (
      <span className="pr-avatar grid shrink-0 place-items-center rounded-full font-semibold" style={{ width: size, height: size, fontSize: size * 0.42 }} aria-hidden>
        {login.slice(0, 1).toUpperCase()}
      </span>
    )
  }
  return (
    <img
      src={src || `https://github.com/${encodeURIComponent(login)}.png?size=${size * 2}`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      className="pr-avatar shrink-0 rounded-full"
    />
  )
}

export default Avatar
