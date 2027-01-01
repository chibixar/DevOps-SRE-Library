# DevOps / SRE Library

<p class="home-lead">Vendor-neutral DevOps &amp; SRE reference library for revision and interview prep — 24 themes, 4 formats, complete in English and Russian.</p>

<div class="home-editions">
  <div class="edition-card">
    <div class="edition-head">
      <span class="edition-badge">EN</span>
      <div>
        <div class="edition-title">English Edition</div>
        <div class="edition-sub">24 themes · Guides, Cheatsheets, Deep Dives &amp; Q&amp;A</div>
      </div>
    </div>
    <div class="edition-links">
      <a class="edition-primary" href="./english/devops-sre-library/00-meta/">Full Index →</a>
      <a class="edition-pill" href="./english/devops-sre-library/00-meta/study-roadmap">Study Roadmap</a>
      <a class="edition-pill" href="./english/devops-sre-library/00-meta/glossary">Glossary</a>
      <a class="edition-pill" href="./english/devops-sre-library/interview/01-linux-systems-interview">Interview Q&amp;A</a>
    </div>
  </div>

  <div class="edition-card">
    <div class="edition-head">
      <span class="edition-badge">RU</span>
      <div>
        <div class="edition-title">Русская версия</div>
        <div class="edition-sub">24 темы · Конспекты, Шпаргалки, Deep Dives и Вопросы</div>
      </div>
    </div>
    <div class="edition-links">
      <a class="edition-primary" href="./russian/devops-sre-library/00-meta/">Полный индекс →</a>
      <a class="edition-pill" href="./russian/devops-sre-library/00-meta/study-roadmap">План изучения</a>
      <a class="edition-pill" href="./russian/devops-sre-library/00-meta/glossary">Глоссарий</a>
      <a class="edition-pill" href="./russian/devops-sre-library/interview/01-linux-systems-interview">Собеседование</a>
    </div>
  </div>
</div>

<h2 class="home-section-title">Library Structure</h2>

<div class="tier-schema">
  <div class="tier-node">
    <span class="tier-tag tier-1">Tier 1</span>
    <div class="tier-name">Guide</div>
    <div class="tier-desc">Full concepts, configs, comparison tables &amp; failure modes.</div>
  </div>
  <div class="tier-arrow" aria-hidden="true">→</div>
  <div class="tier-node">
    <span class="tier-tag tier-2">Tier 2</span>
    <div class="tier-name">Cheatsheet</div>
    <div class="tier-desc">Tables-only condensation for 30-second pre-interview review.</div>
  </div>
  <div class="tier-arrow" aria-hidden="true">→</div>
  <div class="tier-node">
    <span class="tier-tag tier-3">Tier 3</span>
    <div class="tier-name">Deep Dive</div>
    <div class="tier-desc">Kernel, protocol &amp; internals mastery with worked examples.</div>
  </div>
  <div class="tier-arrow" aria-hidden="true">→</div>
  <div class="tier-node">
    <span class="tier-tag tier-qa">Q&amp;A</span>
    <div class="tier-name">Interview Drills</div>
    <div class="tier-desc">Tap-to-reveal questions from Warm-up to Scenario level.</div>
  </div>
</div>

<div class="home-roadmap-head">
  <h2 class="home-section-title">Where to Start — Learning Path</h2>
  <div class="home-roadmap-links">
    <a href="./english/devops-sre-library/00-meta/study-roadmap">Full Roadmap (EN)</a>
    <span>·</span>
    <a href="./russian/devops-sre-library/00-meta/study-roadmap">План (RU)</a>
  </div>
</div>

<div class="roadmap-grid">
  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 1</span>
      <span class="phase-name">Fundamentals</span>
    </div>
    <div class="phase-desc">Start here — everything else builds on Linux &amp; networking.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/01-linux-systems/linux-systems">01 Linux Systems</a>
      <a href="./english/devops-sre-library/02-networking/networking">02 Networking</a>
    </div>
  </div>

  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 2</span>
      <span class="phase-name">Cloud &amp; IaC</span>
    </div>
    <div class="phase-desc">Managed cloud primitives, Terraform state &amp; federated identity.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/03-cloud-aws/aws">03 Cloud (AWS)</a>
      <a href="./english/devops-sre-library/04-terraform-terragrunt/terraform-terragrunt">04 Terraform</a>
      <a href="./english/devops-sre-library/18-identity-access/identity-access">18 Identity &amp; Access</a>
    </div>
  </div>

  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 3</span>
      <span class="phase-name">Containers &amp; Orchestration</span>
    </div>
    <div class="phase-desc">Container runtimes, Kubernetes internals &amp; service mesh.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/05-containers-docker/containers-docker">05 Containers</a>
      <a href="./english/devops-sre-library/06-kubernetes/kubernetes">06 Kubernetes</a>
      <a href="./english/devops-sre-library/19-service-mesh/service-mesh">19 Service Mesh</a>
    </div>
  </div>

  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 4</span>
      <span class="phase-name">Delivery &amp; Quality</span>
    </div>
    <div class="phase-desc">CI/CD pipelines, GitOps reconciliation &amp; automated testing.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/07-ci-cd/ci-cd">07 CI/CD</a>
      <a href="./english/devops-sre-library/08-gitops-delivery/gitops-delivery">08 GitOps</a>
      <a href="./english/devops-sre-library/21-testing-quality-engineering/testing-quality-engineering">21 Testing &amp; QA</a>
    </div>
  </div>

  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 5</span>
      <span class="phase-name">Observability &amp; SRE</span>
    </div>
    <div class="phase-desc">Metrics, logs, traces, incident response &amp; error budgets.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/09-observability/observability">09 Observability</a>
      <a href="./english/devops-sre-library/10-incident-management/incident-management">10 Incidents</a>
      <a href="./english/devops-sre-library/16-sre-practices/sre-practices">16 SRE Practices</a>
    </div>
  </div>

  <div class="phase-card">
    <div class="phase-header">
      <span class="phase-num">Phase 6</span>
      <span class="phase-name">Data, Security &amp; Architecture</span>
    </div>
    <div class="phase-desc">Storage engines, streaming, security, automation, design &amp; coding.</div>
    <div class="phase-chips">
      <a href="./english/devops-sre-library/12-databases-storage/databases-storage">12 Databases</a>
      <a href="./english/devops-sre-library/24-postgresql/postgresql">24 PostgreSQL</a>
      <a href="./english/devops-sre-library/13-messaging-streaming/messaging-streaming">13 Messaging</a>
      <a href="./english/devops-sre-library/23-kafka/kafka">23 Kafka</a>
      <a href="./english/devops-sre-library/11-security/security">11 Security</a>
      <a href="./english/devops-sre-library/14-scripting-automation/scripting-automation">14 Scripting</a>
      <a href="./english/devops-sre-library/15-architecture-patterns/architecture-patterns">15 Architecture</a>
      <a href="./english/devops-sre-library/20-finops-cost-optimization/finops-cost-optimization">20 FinOps</a>
      <a href="./english/devops-sre-library/17-system-design/system-design">17 System Design</a>
      <a href="./english/devops-sre-library/22-algorithms/algorithms">22 Algorithms</a>
    </div>
  </div>
</div>
