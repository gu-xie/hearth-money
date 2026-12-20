# Track property, vehicles and other assets

Open **Accounts → Property & vehicles → Add asset**. For a bank account or a loan, use **Connect bank** or **Add Manual Account** instead.

1. Choose **Real estate**, **Vehicle**, **Valuable** or **Other asset**. Give it a name, then choose **Household** or **Only me**. Shared assets show their name, values, value history and linked loan to household members. Only the owner can edit values or see a saved property ID or VIN.
2. Enter the full value in USD and its date. For a home worth $500,000 with a $300,000 mortgage, enter $500,000 for the home and keep the mortgage in Accounts at −$300,000.
3. Optionally select the existing debt in **Linked loan or mortgage**. It must be visible, have the same sharing setting and be unlinked. Add a missing loan from **Property & vehicles → Add loan**, then open **Value & history** on the asset. Changing visibility or hiding either account removes the link.
4. Choose **Save asset**. The example shows $200,000 of equity. The link only affects the equity display. Net worth already includes each account exactly once.

If Hearth finds an asset with the same name, choose **Update existing asset**. Only confirm a separate asset when you own two distinct items. A property ID or VIN can be linked once per owner, even if the asset is hidden.

If you already created an **Other** manual account for the same property, choose **Track … as an asset** on this page to keep its balance history. Accounts with negative values can't be converted. For a [Monarch import](MONARCH_IMPORT.md#homes-cars-and-other-assets), review the suggested asset type and choose an existing destination if you have one.

## Update a value or correct history

Open **Value & history**. Enter a new value and date, or expand the list of values and use the pencil on a specific date. Replacing a value requires confirming the previous and incoming amounts. An earlier entry leaves the current value unchanged. To edit only the name, sharing or link, leave the new value blank.

When you sell an asset, record zero on the sale date so earlier history stays in net worth. Hiding removes the asset from all periods. Deleting removes its history. Linked loans remain in Accounts.

## Optional estimates

Manual entry works without any service account. Expand the provider section in the editor for these options.

- **Homes** — Paste the Zillow home listing URL or numeric property ID (ZPID). Hearth keeps only the ID. Open the listing on [Zillow](https://www.zillow.com/how-much-is-my-home-worth/) to check a value yourself. An in-app Zestimate requires [Zillow approval](https://www.zillowgroup.com/developers/api/zestimate/zestimates-api/) and a [Bridge access token](https://bridgedataoutput.com/docs/usage/auth/) authorized for this use, including storage.
- **Vehicles** — Enter a 17-character VIN to link a vehicle. You can check a value on [Kelley Blue Book](https://www.kbb.com/whats-my-car-worth/) and enter it manually. In-app estimates require a [VinAudit Market Values API key](https://data.vinaudit.com/market-values-api). The lookup uses the VIN and returns a market average. It does not adjust for your specific mileage, damage or condition.

For in-app lookups, use **Set up … access** and **Save access**. Credentials are encrypted in your vault for your profile. **Manage access** lets you replace or remove a credential independently of your assets. Use only credentials licensed for this purpose. Providers may charge for requests.

**Get … estimate** sends the identifier to that provider. Opening a website link separately opens the provider's site. Hearth never requests a price during import or bank sync. The network log records the service and request status without the query string or authorization header. Demo and local-only modes disable in-app lookups.

Review the result, select **Use estimate**, then save the asset. The entry uses the retrieval date. Changing the amount or date records it as a manual value. Estimates can differ from a sale price. A missing or failed estimate leaves your existing history untouched.
