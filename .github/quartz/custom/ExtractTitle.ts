import { QuartzTransformerPlugin } from "../plugins/types"
import { Root } from "mdast"
import { toString } from "mdast-util-to-string"

export const ExtractTitle: QuartzTransformerPlugin = () => {
  return {
    name: "ExtractTitle",
    markdownPlugins() {
      return [
        () => {
          return (tree: Root, file) => {
            const firstH1Index = tree.children.findIndex(
              (node) => node.type === "heading" && node.depth === 1,
            )
            if (firstH1Index !== -1) {
              const h1Node = tree.children[firstH1Index]
              const title = toString(h1Node).trim()
              if (title) {
                file.data.frontmatter = {
                  ...(file.data.frontmatter ?? { title }),
                  title,
                }
                tree.children.splice(firstH1Index, 1)
              }
            }
          }
        },
      ]
    },
  }
}
