import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "../components/types"
import breadcrumbsStyle from "../components/styles/breadcrumbs.scss"
import { FullSlug, resolveRelative, simplifySlug } from "../util/path"
import { classNames } from "../util/lang"
import { trieFromAllFiles } from "../util/ctx"

const FOLDER_LABELS: Record<string, string> = {
  english: "English",
  russian: "Русский",
  "00-meta": "00 · Meta",
  "01-linux-systems": "01 · Linux Systems",
  "02-networking": "02 · Networking",
  "03-cloud-aws": "03 · Cloud (AWS)",
  "04-terraform-terragrunt": "04 · Terraform / Terragrunt",
  "05-containers-docker": "05 · Containers / Docker",
  "06-kubernetes": "06 · Kubernetes",
  "07-ci-cd": "07 · CI/CD",
  "08-gitops-delivery": "08 · GitOps / Delivery",
  "09-observability": "09 · Observability",
  "10-incident-management": "10 · Incident Management",
  "11-security": "11 · Security",
  "12-databases-storage": "12 · Databases / Storage",
  "13-messaging-streaming": "13 · Messaging / Streaming",
  "14-scripting-automation": "14 · Scripting / Automation",
  "15-architecture-patterns": "15 · Architecture Patterns",
  "16-sre-practices": "16 · SRE Practices",
  "17-system-design": "17 · System Design",
  "18-identity-access": "18 · Identity & Access",
  "19-service-mesh": "19 · Service Mesh",
  "20-finops-cost-optimization": "20 · FinOps & Cost",
  "21-testing-quality": "21 · Testing & QA",
  "22-algorithms-data-structures": "22 · Algorithms & DS",
  "23-kafka": "23 · Kafka",
  "24-postgresql": "24 · PostgreSQL",
  interview: "Interview Q&A",
  "deep-dives": "Deep Dives",
}

function formatFolderLabel(segment: string, fallback: string, isRussian: boolean): string {
  if (segment === "interview" && isRussian) return "Собеседование"
  if (segment === "00-meta" && isRussian) return "00 · Мета"
  if (FOLDER_LABELS[segment]) return FOLDER_LABELS[segment]
  return fallback.replaceAll("-", " ")
}

const CustomBreadcrumbs: QuartzComponent = ({
  fileData,
  allFiles,
  displayClass,
  ctx,
}: QuartzComponentProps) => {
  const trie = (ctx.trie ??= trieFromAllFiles(allFiles))
  const slugParts = fileData.slug!.split("/")
  const pathNodes = trie.ancestryChain(slugParts)

  if (!pathNodes) return null

  const isRussian = fileData.slug!.startsWith("russian/")
  const filteredNodes = pathNodes.filter((node) => node.slugSegment !== "devops-sre-library")

  const crumbs = filteredNodes.map((node, idx) => {
    const isLast = idx === filteredNodes.length - 1
    let displayName: string
    if (idx === 0) {
      displayName = isRussian ? "Главная" : "Home"
    } else if (isLast && !node.isFolder) {
      displayName = node.displayName
    } else {
      displayName = formatFolderLabel(node.slugSegment, node.displayName, isRussian)
    }

    return {
      displayName,
      path: isLast ? "" : resolveRelative(fileData.slug!, simplifySlug(node.slug)),
      isLast,
    }
  })

  return (
    <nav class={classNames(displayClass, "breadcrumb-container")} aria-label="breadcrumbs">
      {crumbs.map((crumb, index) => (
        <div class="breadcrumb-element">
          {crumb.isLast ? (
            <span class="breadcrumb-current">{crumb.displayName}</span>
          ) : (
            <a href={crumb.path}>{crumb.displayName}</a>
          )}
          {index !== crumbs.length - 1 && <p> ❯ </p>}
        </div>
      ))}
    </nav>
  )
}

CustomBreadcrumbs.css =
  breadcrumbsStyle +
  `
.breadcrumb-current {
  color: var(--gray);
  font-size: inherit;
}
`

export default (() => CustomBreadcrumbs) satisfies QuartzComponentConstructor
