# Move your history from Monarch to Hearth Money

Open **Import & Monarch → Monarch CSV**. Try **Load Sample Monarch Export** for a practice run. Outside demo mode, the sample is preview-only. **Use my own files** clears the sample.

For an active account, connect the bank first if you can. Let the first sync finish so Hearth has recent charges and balances to compare. If the bank is unavailable, import into a new manual account and [link it later](#connect-a-bank-after-importing). A closed account can stay manual.

## 1. Download the files

1. Open Monarch on the web and go to **Settings → Data**.
2. Choose **Download transactions**. Keep the original headers, IDs, signs and statement descriptions.
3. Under **Download account balances**, choose the accounts whose net worth history you want and download the CSV.
4. Drop either file or both files together into Hearth. You can also paste one export with its headers. Use **Save progress** to keep a private copy of the files and choices in your vault. Without a saved draft, leaving the page loses your unfinished work.

For a single account, open **Accounts → the account → Edit** in Monarch and choose the download option. For a large export, use smaller date ranges on the Transactions page. See [Monarch’s export guide](https://help.monarch.com/hc/en-us/articles/15526600975764-Downloading-Transaction-or-Account-History).

Use unzipped UTF-8 CSV files in USD. The complete request, including encoded files and choices, must fit within 16 MiB. If an export approaches that size, import smaller batches. Overlapping batches are supported. Give different accounts distinct names before export, especially if both are called “Checking.”

| File | Required information | Other information Hearth can use |
| --- | --- | --- |
| Transactions | Date, Amount, Merchant or Original Statement | Account, Account ID, Account Type, Account Subtype, Account Status, Is Closed, Closed On, Institution, Last Four, Id or Transaction ID, Category, Notes, Tags, Currency |
| Balances | Date, Balance or Amount | Account, Account ID, Account Type, Account Subtype, Account Status, Is Closed, Closed On, Institution, Last Four, Currency |

If a file has no account column, review the name suggested from the filename or type one on the Files step, then choose **Assign**. Keep the same name across both exports. Check every warning. Correct damaged dates, currencies or amounts in the source and re-upload, or explicitly continue with the valid rows. Use **Bank CSV**, **OFX / QFX** or **QIF** for ordinary statements.

### Pause and resume

On vaults with draft support, Hearth automatically creates a private encrypted draft as soon as your uploaded files finish previewing and turns **Autosave on** for account confirmations, categories, session tags, transaction choices, filters, and your current row. Wait for **Autosave on** before leaving, or use **Save & exit**. Saving a draft changes nothing in the ledger.

Return to **Import & Monarch → Your imports** to see each session’s progress (accounts reviewed and transaction decisions left) and choose **Resume draft**. Hearth checks the saved files against the current ledger. If a destination disappeared or a bank entry changed, review the affected choices again. If two sessions try to save the same draft, reopen the newest version or use **Save as a copy** to keep your edits separate. **Delete draft** discards only the saved files and choices for that draft.

## 2. Match accounts

Hearth proposes a destination and infers common account types (vehicles, street-address properties, dividend/retirement investments, credit cards, loans, mortgages) for each account. Check the institution, last four digits, account type, sharing and expected balance. **Confirm & next** advances one account at a time, or open **Review in bulk** to inspect, tweak, and confirm all ready accounts together while keeping ambiguous or conflicting accounts in individual review. For the final account, **Choose categories** or **Review balances** confirms the destination and moves on. These actions only update the preview.

- If Monarch includes a status or closing date, Hearth shows that evidence and flags conflicts. Closing a new manual account requires choosing a date. A zero balance alone never closes an account.
- When **Ask Decision API** is available, review the provider and redacted questions first. Choosing **Classify & prefill** runs across all eligible accounts and auto-populates untouched new manual accounts in place with high-confidence account types, suggested closing dates (for new accounts with clear closure evidence), and positive-debt balance sign flips — all badged with one-click **Undo auto-fill**. Existing accounts keep their type and status.
- The preview explains the evidence behind each suggestion. Hearth checks saved mappings, names, last four digits, institution and type, previously linked transactions, matching posted activity and matching balances on the same dates. Repeat files, zero balances and a long stretch of identical balances do not count as independent clues.
- When strong signals disagree or two accounts match equally well, select a destination yourself. You can also choose a new manual account or skip it. A product name alone is insufficient to match a closed account to a current card. Hidden accounts aren't suggested.
- You can go back and correct an earlier choice. Changing your destination or the range of history being imported requires another confirmation. Adding a file or connecting a bank refreshes untouched suggestions.
- If an account changed names, send both names to the same bank or select **Same as** to combine them into one new manual account. When a file supplies account IDs, Hearth remembers a hash of each ID to recognize later renames. If two accounts reuse a name with different IDs, give them distinct names in the files before importing.
- For a new manual account, review its account type and choose **Household** or **Only me**. The default is Household. Existing accounts keep their sharing. If the file supplies a last-four column, Hearth saves those digits on a new manual bank account to help match a future connection. A later merge requires the bank and manual account to have the same owner and sharing.
- Leave **Check all dates for duplicates** as it is to fill gaps throughout the ledger. **Use bank start date** imports transactions strictly before the first posted bank date. This can leave gaps after that date. The cutoff does not limit balance history.
- **Skip this account** excludes both transactions and balances. If an account contains both, you can also turn off just its balance history.

### Homes, cars and other assets

Choose **Real estate**, **Vehicle**, **Valuable** or **Other asset** for a new asset, or select an existing asset you own. Use positive amounts for the full value. Import the mortgage or loan separately as a liability. Only the owner can import values for a shared asset.

After saving, **Manage assets** opens [Property & vehicles](ASSETS.md). Link a loan, check a valuation or add a dated value there. Importing an export never contacts a valuation provider. Asset history stays separate from bank account merges.

### Verify balances

Hearth uses one snapshot per destination account and calendar date. It adds missing dates, counts equal values once and shows disagreements side by side. Saved bank and manual snapshots take priority. For a date with no saved value, the first row wins. To correct an earlier Monarch import, expand the conflicts and select **Replace conflicting balances** for that account. This cannot overwrite bank or manual snapshots.

Connected accounts keep their current bank balance. New manual accounts start at the newest included balance or $0 without one. An older backfill does not replace a more recent manual snapshot. Debts usually appear as negative values. If the preview has the wrong sign, check the account type and use **Reverse balance signs** for that export. This choice applies only to balances.

For a closed account whose last exported balance is nonzero, open **Was this account closed?** and enter a date on or after its last activity and after its last nonzero balance. Hearth records a $0 ending balance on that date so the old amount stops carrying forward in net worth. This has no effect at the bank.

## 3. Decide how to categorize

Balance-only imports go straight to review.

| Choice | What happens |
| --- | --- |
| Use Hearth categories | Apply category rules, consistent reviewed merchant choices and local classification. Fall back to the Monarch category. |
| Keep Monarch categories | Reuse matching category names and create missing ones under Imported. Blank or uncategorized rows stay available for review. |
| Recategorize from scratch | Use Hearth rules, reviewed merchant history and local classification without the Monarch category hint. Unknowns stay uncategorized. |

Choose a destination for any individual category to override the method. **Leave for review** keeps new rows uncategorized. Check **Also recategorize matching transactions already in Hearth** if you want to revisit existing categories. Without that choice, Hearth can fill blank bank categories on first import and preserves categories on repeat imports, including intentional blanks. A failed guess never clears an existing category. Reviewed, category-locked, hidden, split and paired rows keep their category.

**Mark new categorized history as reviewed** is optional. It keeps those new, settled entries out of the review inbox and lets consistent choices guide future merchant matches. It leaves existing, pending and uncategorized rows alone. Category mapping and recategorization run locally in your vault.

Everyone in your household can see category and tag names, even for **Only me** accounts. You can also set an optional **Session tag** on the Categories step to tag every imported and matched transaction in this batch (for one-click filtering from the receipt and clean reversal on purge). The preview lists new names and warns before creating any from private history. To avoid sharing a name, choose an existing category or **Leave for review**, clear any new session tag, and turn off **Include Monarch tags**. Existing tags stay in place.

For overlapping date ranges, choose **Import Another File** after saving. On the next Categories step, **Reuse previous choices** applies the last method, matching category mappings and tag preference. Review status, changes to existing transactions and individual match decisions need a fresh choice. This shortcut lasts only while you stay on the import page.

## 4. Review transactions

With outstanding matches, **Review transactions** opens a dedicated queue. Each choice advances to the next unresolved pair. Use **Your decisions** to revisit a previous answer, **Reset decision** to reconsider a row or **Undo** to revert the latest individual or bulk change while on this screen. Use **Show all remaining** to leave a filtered view. When there are no outstanding decisions, the final review still lets you open the transactions.

**Review in bulk** includes eligible pairs on every page of the current filter. Inspect the proposals, choose **Same transaction**, **Keep both** or **Decide later** per pair and check the counts before applying. Only pairs explicitly verified by the vault as unambiguous, settled, unprotected comparisons with the same signed amount qualify. Pending charges, competing matches, dense same-day buckets, repeated CSV rows without IDs, amount-only comparisons, older vaults without server-verified eligibility, and manual account merges require individual review.

**Ask Decision API** is optional. For pairs it compares merchant descriptions and days apart; rows whose merchant name fell back to the raw Original Statement are excluded by default. For accounts it can use product and institution names, type, subtype, balance sign and closure clues. Review the named providers, routing mode (single, fallback, or compare), and redacted sample before continuing. External endpoints must use HTTPS, and turning on local-only mode immediately blocks external primary, fallback, and shadow requests. Hearth strips numeric identifiers and withholds raw files, amounts, dates and notes. Descriptive text can still be sensitive. Repeated questions share a result. Only calibrated answers meeting the configured confidence threshold of at least 90% are suggested; text-only fallbacks abstain. The API never commits changes. You can continue manually when it is off or unavailable.

| Preview | What to check |
| --- | --- |
| Previously linked | The same Monarch transaction ID is already linked in this account. If the amount or posting date changed, compare values. Hearth keeps the saved ledger values. |
| Matched | Same account, signed cents, posting date and matching merchant or statement. Open the row under **Duplicates** and choose **Keep both** to distinguish a second real payment before the first link. |
| Repeat | The same row is already represented in the files. Distinct transaction IDs remain distinct, even for two identical purchases. |
| Check match | Compare dates, merchants, amounts and categories. Use **Same transaction** for one charge or **Keep both** for separate charges. This includes close dates, pending tips and identical rows without IDs. |
| Similar amounts | Renamed merchants can obscure an overlap. Compare up to six entries in the same account with the same signed amount within seven days. Choose **Link this entry** only if you recognize it. An amount alone never triggers a merge. |
| New | Hearth will add a transaction. Use **Skip row** to omit a purchase from this batch. The Excluded filter lets you put it back. |

Hearth can link each existing transaction only once in a batch. A linked bank row keeps its identity, merchant and settlement data. The importer can fill an empty note and combine tags. Pending charges remain pending until the bank posts or withdraws them. Transfers are paired when both sides in the import are classified as transfers, have opposite amounts and matching currency, and occur in different accounts within five days.

For example, suppose the bank already shows a $42.50 purchase from May 6. Monarch shows the same merchant and amount on May 5 and also contains a $20 purchase from April. Confirming the date difference leaves one bank purchase dated May 6 and adds only the April purchase. Selecting **Keep both** instead adds two purchases. Check the new-row count before saving.

## 5. Confirm the import

Check the account totals, balance conflicts, new categories, tags and any warnings. **Import history** saves the reviewed changes together. **Save matches** appears when only links need to be remembered. If the ledger changes while you review, refresh the preview and confirm the new totals. If the connection drops during a save, refresh before retrying. Uploading the same complete history again should add zero transactions and zero balance dates.

### Correct or purge an import

Open **Manage imports** on the receipt or return to **Import & Monarch → Your imports**. Locate the batch by time and totals.

- **Reopen for cleanup** starts a new preview of saved files against the current ledger. Include previously skipped rows, revise category choices or correct imported balances. Existing saved links still take priority. To undo an incorrect match, reverse the original batch first.
- **Remove files** removes the saved export and choices. The ledger and its separate undo record stay in place.
- **Review purge** previews the records Hearth would remove or restore. Check the counts carefully. If the files were saved, leave the draft option selected and choose **Purge & redo** to return to account review with the previous choices. Otherwise **Purge import** requires the original CSVs to import again. Confirming a purge changes the ledger for everyone with access to those records.
- A later edit, bank update, new link or change in account access can block reversal. If so, the whole batch stays intact. Review the newer activity before trying again. Only file imports recorded with this version of the vault support purge. Earlier imports and separate account merges do not have a reversible change record.

## 6. Verify the handoff

- **Review uncategorized** opens imported rows still missing a category. **View Transactions** searches the ledger for `is:monarch` across all imports.
- **View net worth** opens the report with the full available balance history. Compare an early date and a recent date with the source.
- **Manage bank sync** opens the Connection Health Dashboard in Accounts. Check for failed connections, use **Sync Now** if needed, and verify the household auto-sync schedule. An admin can change it. Local-only mode pauses remote feeds. Importing alone never signs into a bank or changes the schedule.

## Connect a bank after importing

1. Connect the bank and let its first sync finish. Until you merge, both accounts can contribute to net worth.
2. On the receipt or under **Import & Monarch → Link previously imported history**, choose the imported manual account. Check any suggested bank and its matching evidence, or pick a connected account yourself. Both accounts must have the same owner and sharing setting. If you used the older transaction-only importer, first preview your export against that imported account and save the matching rows. Older accounts with recorded Monarch balance history are recognized during the upgrade. Ordinary manual accounts stay separate.
3. Choose **Compare history**. Review overlapping balances and transactions. A reviewed category, a valid split or a paired transfer can move to a compatible bank entry with your confirmation. If edits on both sides conflict, cancel and inspect them in the ledger. Keeping both counts both entries.
4. Choose **Merge accounts**. Hearth moves the remaining history, updates the account mappings and retires the separate manual account. The bank retains its current balance and connection. If you started from another draft, use **Continue importing files**.

Keep a copy of the original export until the ledger, net worth and next bank sync agree. CSV migration covers transactions and balance history. It does not recreate Monarch bank connections, budgets or automation rules.
