# Meta ads, phase 1: how it works and what to set up in Meta

## Flow

| Step | Who | What happens on Meta |
|---|---|---|
| Prepare a draft | Owner, platform admin, Marketing Manager | nothing |
| Send for approval | same | nothing |
| Approve or reject | Owner, platform admin | on approval: campaign, ad set, creative and ad are created **paused** |
| Activate | Owner, platform admin | ad, ad set and campaign are switched on |
| Pause | Owner, platform admin, Marketing Manager | campaign is paused |
| Sync | anyone who can see campaigns | status is read back |

The status shown is the one Meta confirmed. If Meta does not confirm a pause, RealCRM says the ad may still be spending.

## Safety switches (server `.env`)

    META_ADS_ENABLED=false             # true: approved campaigns are really created on Meta (paused)
    META_ADS_ACTIVATION_ENABLED=false  # true: the owner can really switch them on (spends money)
    META_ADS_MAX_DAILY_BUDGET=5000     # per campaign, in the ad account's currency

They apply when `META_ADAPTER=meta`. Pausing is never blocked by them.

A campaign also needs a Meta ads budget for its project in RealCRM's Budget page, for every month it runs.
Set an account spending limit in Meta Ads Manager too: it is the only limit RealCRM cannot get wrong.
Meta treats a daily budget as an average, so one day can cost more than it (not re-checked for this phase).

## Meta dashboard

1. developers.facebook.com, your app: add the **Marketing API** product.
2. Permissions: `ads_management` and `ads_read`, besides the Page permissions already used. If the app uses a
   Facebook Login for Business configuration (`META_LOGIN_CONFIG_ID`), add both **inside that configuration**.
3. Keep the redirect address already used: `http://localhost:5173/connections/callback`.
4. In Meta Business settings: an active ad account with a payment method, linked to the same business as the Page.
5. **Connect Facebook again** in RealCRM. Connections made before this change hold no ads token.
6. Leave "Require App Secret" (App Settings, Advanced) **off** for now: the ads calls send the proof, the older
   Page publishing calls do not.
7. Own ad account only: Standard access is enough. Clients' ad accounts need Advanced access (App Review, and
   business verification where Meta asks for it).
8. Lead campaigns need a lead form made in Meta; RealCRM asks for its ID.

## Limits of phase 1

- Picture ads only (PNG or JPG saved in RealCRM). No video ads.
- Goals: website visits, awareness, lead form. "Conversions" needs a Meta Pixel and is refused.
- Location: all of India, or cities with a 25 to 80 km radius. No age, gender, interest or PIN code targeting.
- If Meta shares more than one ad account, the first one is used. Check its name before approving.
- No results (spend, clicks, leads) are read back yet. Status changes made in Ads Manager appear after **Sync**.
- Disconnecting Facebook removes the ads token: **pause running campaigns first**.
- If Meta answers a create request with a timeout, a retry can leave an extra paused object in Ads Manager.
- Nothing here has been tried against real Meta. Field names come from Meta's v27.0 documentation; the pages
  read did not give one complete list of valid combinations per goal, so the first real test should be a paused one.
