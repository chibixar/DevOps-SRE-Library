import { PageLayout, SharedLayout } from "./quartz/cfg"
import * as Component from "./quartz/components"
import LanguageSwitcher from "./quartz/custom/LanguageSwitcher"
import CustomBreadcrumbs from "./quartz/custom/CustomBreadcrumbs"
import InterviewControls from "./quartz/custom/InterviewControls"

export const sharedPageComponents: SharedLayout = {
  head: Component.Head(),
  header: [],
  afterBody: [],
  footer: Component.Footer({
    links: {
      GitHub: "https://github.com/chibixar/DevOps-SRE-Library",
      "English Index": "https://chibixar.github.io/DevOps-SRE-Library/english/devops-sre-library/00-meta/",
      "Русский Индекс": "https://chibixar.github.io/DevOps-SRE-Library/russian/devops-sre-library/00-meta/",
    },
  }),
}

const explorerConfig = Component.Explorer({
  title: "Library",
  folderDefaultState: "collapsed",
  folderClickBehavior: "collapse",
  mapFn: (node) => {
    const folderLabels: Record<string, string> = {
      english: "English",
      russian: "Русский",
      "devops-sre-library": "DevOps / SRE Library",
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
      "21-testing-quality-engineering": "21 · Testing & QA",
      "22-algorithms": "22 · Algorithms & DS",
      "23-kafka": "23 · Kafka",
      "24-postgresql": "24 · PostgreSQL",
      interview: "Interview Q&A",
      "deep-dives": "Deep Dives",
    }
    if (node.isFolder) {
      const slug = node.slugSegment
      if (slug === "interview" && node.slug.startsWith("russian/")) {
        node.displayName = "Собеседование"
      } else if (slug === "00-meta" && node.slug.startsWith("russian/")) {
        node.displayName = "00 · Мета"
      } else if (folderLabels[slug]) {
        node.displayName = folderLabels[slug]
      }
    }
  },
})

export const defaultContentPageLayout: PageLayout = {
  beforeBody: [
    Component.ConditionalRender({
      component: CustomBreadcrumbs(),
      condition: (page) => page.fileData.slug !== "index",
    }),
    Component.ArticleTitle(),
    Component.ConditionalRender({
      component: Component.ContentMeta(),
      condition: (page) => page.fileData.slug !== "index",
    }),
    Component.ConditionalRender({
      component: InterviewControls(),
      condition: (page) =>
        Boolean(
          page.fileData.slug?.includes("/interview/") &&
            !page.fileData.slug?.endsWith("/interview/index"),
        ),
    }),
  ],
  left: [
    Component.PageTitle(),
    Component.MobileOnly(Component.Spacer()),
    Component.Flex({
      components: [
        {
          Component: Component.Search(),
          grow: true,
        },
        { Component: LanguageSwitcher() },
        { Component: Component.Darkmode() },
        { Component: Component.DesktopOnly(Component.ReaderMode()) },
      ],
    }),
    explorerConfig,
  ],
  right: [
    Component.ConditionalRender({
      component: Component.DesktopOnly(Component.TableOfContents()),
      condition: (page) => page.fileData.slug !== "index",
    }),
    Component.ConditionalRender({
      component: Component.Backlinks(),
      condition: (page) => page.fileData.slug !== "index",
    }),
  ],
}

export const defaultListPageLayout: PageLayout = {
  beforeBody: [CustomBreadcrumbs(), Component.ArticleTitle(), Component.ContentMeta()],
  left: [
    Component.PageTitle(),
    Component.MobileOnly(Component.Spacer()),
    Component.Flex({
      components: [
        {
          Component: Component.Search(),
          grow: true,
        },
        { Component: LanguageSwitcher() },
        { Component: Component.Darkmode() },
      ],
    }),
    explorerConfig,
  ],
  right: [],
}
