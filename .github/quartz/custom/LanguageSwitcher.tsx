import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "../components/types"
import { FullSlug, resolveRelative, simplifySlug } from "../util/path"
import { classNames } from "../util/lang"

const LanguageSwitcher: QuartzComponent = ({ fileData, displayClass }: QuartzComponentProps) => {
  const slug = fileData.slug
  if (!slug) return null

  let targetSlug: string | null = null
  let label = ""
  let title = ""

  if (slug.startsWith("english/")) {
    targetSlug = "russian/" + slug.slice("english/".length)
    label = "RU"
    title = "Switch to Russian / Переключить на русский"
  } else if (slug.startsWith("russian/")) {
    targetSlug = "english/" + slug.slice("russian/".length)
    label = "EN"
    title = "Switch to English / Переключить на английский"
  } else {
    return null
  }

  const href = resolveRelative(slug, simplifySlug(targetSlug as FullSlug))

  return (
    <a
      href={href}
      class={classNames(displayClass, "lang-switcher")}
      title={title}
      aria-label={title}
      data-no-popover="true"
    >
      {label}
    </a>
  )
}

LanguageSwitcher.css = `
.lang-switcher {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 2rem;
  min-width: 2.15rem;
  padding: 0 0.45rem;
  border-radius: 5px;
  border: 1px solid var(--lightgray);
  background: transparent;
  color: var(--darkgray);
  font-family: var(--headerFont);
  font-size: 0.78rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  line-height: 1;
  text-decoration: none;
  box-sizing: border-box;
  transition: border-color 0.2s ease, color 0.2s ease, background-color 0.2s ease;
}

.lang-switcher:hover {
  border-color: var(--secondary);
  color: var(--secondary);
  background-color: var(--highlight);
}
`

export default (() => LanguageSwitcher) satisfies QuartzComponentConstructor
