# Move your history from Monarch to Hearth Money

Open **Import & Monarch → Monarch CSV**. Try **Load Sample Monarch Export** for a practice run. Outside demo mode, the sample is preview-only. **Use my own files** clears the sample.

For an active account, connect the bank first if you can. Let the first sync finish so Hearth has recent charges and balances to compare. If the bank is unavailable, import into a new manual account and [link it later](#connect-a-bank-after-importing). A closed account can stay manual.

## 1. Download the files

1. Open Monarch on the web and go to **Settings → Data**.
2. Choose **Download transactions**. Keep the original headers, IDs, signs and statement descriptions.
3. Under **Download account balances**, choose the accounts whose net worth history you want and download the CSV.
4. Drop either file or both files together into Hearth. You can also paste one export with its headers. Files stay in the current draft until you confirm, clear the draft or leave the page.

For a single account, open **Accounts → the account → Edit** in Monarch and choose the download option. For a large export, use smaller date ranges on the Transactions page. See [Monarch’s export guide](https://help.monarch.com/hc/en-us/articles/15526600975764-Downloading-Transaction-or-Account-History).

Use unzipped UTF-8 CSV files in USD. The complete request, including encoded files and choices, must fit within 16 MiB. If an export approaches that size, import smaller batches. Overlapping batches are supported. Give different accounts distinct names before export, especially if both are called “Checking.”

| File | Required information | Other information Hearth can use |
| --- | --- | --- |
| Transactions | Date, Amount, Merchant or Original Statement | Account, Account ID, Account Type, Institution, Last Four, Id or Transaction ID, Category, Notes, Tags, Currency |
| Balances | Date, Balance or Amount | Account, Account ID, Account Type, Institution, Last Four, Currency |

If a file has no account column, review the name suggested from the filename or type one on the Files step, then choose **Assign**. Keep the same name across both exports. Check every warning. Correct damaged dates, currencies or amounts in the source and re-upload, or explicitly continue with the valid rows. Use **Bank CSV**, **OFX / QFX** or **QIF** for ordinary statements.

## 2. Match accounts

Hearth proposes a destination for each account. Check the institution, last four digits, account type, sharing and expected balance. **Confirm & next** advances one account at a time. Jump to any account in the list or use the account selector on a phone. For the final account, **Choose categories** or **Review balances** confirms the destination and moves on. These actions only update the preview.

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

**Mark new categorized history as reviewed** is optional. It keeps those new, settled entries out of the review inbox and lets consistent choices guide future merchant matches. It leaves existing, pending and uncategorized rows alone. The importer does not send the export to an AI provider.

Everyone in your household can see category and tag names, even for **Only me** accounts. The preview lists new names and warns before creating any from private history. To avoid sharing a name, choose an existing category or **Leave for review** and turn off **Include Monarch tags**. Existing tags stay in place.

For overlapping date ranges, choose **Import Another File** after saving. On the next Categories step, **Reuse previous choices** applies the last method, matching category mappings and tag preference. Review status, changes to existing transactions and individual match decisions need a fresh choice. This shortcut lasts only while you stay on the import page.

## 4. Reconcile and confirm

| Preview | What to check |
| --- | --- |
| Previously linked | The same Monarch transaction ID is already linked in this account. If the amount or posting date changed, compare values. Hearth keeps the saved ledger values. |
| Matched | Same account, signed cents, posting date and matching merchant or statement. **Check this match** lets you distinguish a second real payment before the first link. |
| Repeat | The same row is already represented in the files. Distinct transaction IDs remain distinct, even for two identical purchases. |
| Check match | Compare dates, merchants, amounts and categories. Use **Same transaction** for one charge or **Keep both** for separate charges. This includes close dates, pending tips and identical rows without IDs. |
| Compare amounts | Renamed merchants can obscure an overlap. Compare up to six entries in the same account with the same signed amount within seven days. Choose **Link this entry** only if you recognize it. An amount alone never triggers a merge. |
| New | Hearth will add a transaction. Use **Skip row** to omit a purchase from this batch. The Excluded filter lets you put it back. |

Hearth can link each existing transaction only once in a batch. A linked bank row keeps its identity, merchant and settlement data. The importer can fill an empty note and combine tags. Pending charges remain pending until the bank posts or withdraws them. Transfers are paired when both sides in the import are classified as transfers, have opposite amounts and matching currency, and occur in different accounts within five days.

For example, suppose the bank already shows a $42.50 purchase from May 6. Monarch shows the same merchant and amount on May 5 and also contains a $20 purchase from April. Confirming the date difference leaves one bank purchase dated May 6 and adds only the April purchase. Selecting **Keep both** instead adds two purchases. Check the new-row count before saving.

**Import history** saves the reviewed changes together. **Save matches** appears when only links need to be remembered. There is no single Undo for an entire import or account merge. If the ledger changes while you review, refresh the preview and confirm the new totals. If the connection drops during a save, refresh before retrying. Uploading the same complete history again should add zero transactions and zero balance dates.

## 5. Verify the handoff

- **Review uncategorized** opens imported rows still missing a category. **View Transactions** searches the ledger for `is:monarch` across all imports.
- **View net worth** opens the report with the full available balance history. Compare an early date and a recent date with the source.
- **Manage bank sync** opens the Connection Health Dashboard in Accounts. Check for failed connections, use **Sync Now** if needed, and verify the household auto-sync schedule. An admin can change it. Local-only mode pauses remote feeds. Importing alone never signs into a bank or changes the schedule.

## Connect a bank after importing

1. Connect the bank and let its first sync finish. Until you merge, both accounts can contribute to net worth.
2. On the receipt or under **Import & Monarch → Link previously imported history**, choose the imported manual account. Check any suggested bank and its matching evidence, or pick a connected account yourself. Both accounts must have the same owner and sharing setting. If you used the older transaction-only importer, first preview your export against that imported account and save the matching rows. Older accounts with recorded Monarch balance history are recognized during the upgrade. Ordinary manual accounts stay separate.
3. Choose **Compare history**. Review overlapping balances and transactions. A reviewed category, a valid split or a paired transfer can move to a compatible bank entry with your confirmation. If edits on both sides conflict, cancel and inspect them in the ledger. Keeping both counts both entries.
4. Choose **Merge accounts**. Hearth moves the remaining history, updates the account mappings and retires the separate manual account. The bank retains its current balance and connection. If you started from another draft, use **Continue importing files**.

Keep a copy of the original export until the ledger, net worth and next bank sync agree. CSV migration covers transactions and balance history. It does not recreate Monarch bank connections, budgets or automation rules.
