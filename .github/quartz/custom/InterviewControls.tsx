import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "../components/types"
import { classNames } from "../util/lang"

const interviewScript = `
function pluralizeRu(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return n + " вопрос";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return n + " вопроса";
  return n + " вопросов";
}

function setupInterviewControls() {
  const bar = document.querySelector(".interview-controls");
  if (!bar) return;

  const callouts = Array.from(document.querySelectorAll('.callout.is-collapsible[data-callout="question"]'));
  const countEl = bar.querySelector(".interview-count");
  const isRu = bar.getAttribute("data-lang") === "ru";

  if (countEl) {
    countEl.textContent = isRu
      ? pluralizeRu(callouts.length)
      : callouts.length + (callouts.length === 1 ? " question" : " questions");
  }

  const expandBtn = bar.querySelector('[data-action="expand"]');
  const collapseBtn = bar.querySelector('[data-action="collapse"]');

  const setAll = (collapse) => {
    for (const div of callouts) {
      div.classList.toggle("is-collapsed", collapse);
      const content = div.querySelector(".callout-content");
      if (content) content.style.gridTemplateRows = collapse ? "0fr" : "1fr";
    }
  };

  const onExpand = () => setAll(false);
  const onCollapse = () => setAll(true);

  if (expandBtn) {
    expandBtn.addEventListener("click", onExpand);
    window.addCleanup(() => expandBtn.removeEventListener("click", onExpand));
  }
  if (collapseBtn) {
    collapseBtn.addEventListener("click", onCollapse);
    window.addCleanup(() => collapseBtn.removeEventListener("click", onCollapse));
  }
}

document.addEventListener("nav", setupInterviewControls);
`

const InterviewControls: QuartzComponent = ({ fileData, displayClass }: QuartzComponentProps) => {
  const isRu = fileData.slug?.startsWith("russian/") ?? false
  return (
    <div class={classNames(displayClass, "interview-controls")} data-lang={isRu ? "ru" : "en"}>
      <span class="interview-count"></span>
      <div class="interview-actions">
        <button type="button" class="interview-btn" data-action="expand">
          {isRu ? "Раскрыть все" : "Expand all"}
        </button>
        <button type="button" class="interview-btn" data-action="collapse">
          {isRu ? "Свернуть все" : "Collapse all"}
        </button>
      </div>
    </div>
  )
}

InterviewControls.afterDOMLoaded = interviewScript
InterviewControls.css = `
.interview-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.6rem;
  margin: 0.9rem 0 0.2rem 0;
  padding: 0.5rem 0.75rem;
  border-radius: 6px;
  border: 1px solid var(--lightgray);
  background: color-mix(in srgb, var(--lightgray) 35%, transparent);
}

.interview-count {
  font-size: 0.85rem;
  font-weight: 600;
  color: var(--darkgray);
}

.interview-actions {
  display: flex;
  gap: 0.4rem;
}

.interview-btn {
  appearance: none;
  background: var(--light);
  color: var(--darkgray);
  border: 1px solid var(--lightgray);
  border-radius: 5px;
  padding: 0.25rem 0.65rem;
  font-family: var(--bodyFont);
  font-size: 0.82rem;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}

.interview-btn:hover {
  border-color: var(--secondary);
  color: var(--secondary);
  background: var(--highlight);
}
`

export default (() => InterviewControls) satisfies QuartzComponentConstructor
