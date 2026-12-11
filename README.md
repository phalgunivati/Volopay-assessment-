# Volopay Growth Assessment — Phalguni A

Repository containing the finalized Volopay Growth Strategy, working **ReferFlow Growth Mode** engineering codebase, reproducibility pack, trigger-backed draft outreach package, and supporting research appendices.

## Key Deliverables
- **Submission ZIP Package:** [Phalguni_A_Volopay_Submission_Package.zip](./Phalguni_A_Volopay_Submission_Package.zip)
- **Formatted PDFs & Supporting Data:** [submission_package/](./submission_package/README.md)
  - `submission_package/pdf/01_Task1_Growth_Strategy.pdf` *(2 pages A4)*
  - `submission_package/pdf/02_Task2_Demo_and_Prompt_Pack.pdf`
  - `submission_package/pdf/03_Task3_Outreach_Drafts.pdf`
  - `submission_package/pdf/04_Research_Appendix_40_Companies.pdf`
  - `submission_package/pdf/05_Final_Prospect_Qualification.pdf`
- **Source Markdown Reports:**
  - [VOLOPAY_FINAL_TASK1_GROWTH_STRATEGY.md](./VOLOPAY_FINAL_TASK1_GROWTH_STRATEGY.md)
  - [VOLOPAY_FINAL_TASK2_DEMO_AND_PROMPT_PACK.md](./VOLOPAY_FINAL_TASK2_DEMO_AND_PROMPT_PACK.md)
  - [VOLOPAY_FINAL_TASK3_OUTREACH.md](./VOLOPAY_FINAL_TASK3_OUTREACH.md)

## Running ReferFlow Locally
Requires **Node.js 22.5+**:
```powershell
cd ReferFlow
npm ci
npm run typecheck
npm test
npm run build
node .\dist\cli.js ui --market india
```
Open `http://127.0.0.1:4646/#/growth` locally for the Growth Intelligence operator dashboard.
