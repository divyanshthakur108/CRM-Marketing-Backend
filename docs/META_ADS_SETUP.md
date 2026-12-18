# Meta ads: how it works and what to set up

## Flow

| Step | Who | What happens on Meta |
|---|---|---|
| Prepare a draft | Owner, platform admin, Marketing Manager | nothing |
| Send for approval | same | nothing |
| Approve or reject | Owner, platform admin | on approval: campaign, ad set, creative and ad are created **paused** |
| Activate | Owner, platform admin | ad, ad set and campaign are switched on |
| Pause | Owner, platform admin, Marketing Manager | campaign is paused |
| Automatic start (optional tick at approval) | server, for an owner who ticked it | on the start date the campaign is switched on once |
| Sync | anyone who can see campaigns | status, spend, impressions, clicks and leads are read back |

The status shown is the one Meta confirmed. If Meta does not confirm a pause, RealCRM says the ad may still be spending.

## Safety switches (server `.env`)

    META_ADS_ENABLED=false             # true: the ad account can be connected
    META_ADS_WRITES_ENABLED=false      # true: approved campaigns are really created on Meta (paused)
    META_ADS_ACTIVATION_ENABLED=false  # true: the owner can really switch them on (spends money)
    META_ADS_MAX_DAILY_BUDGET=5000     # per campaign, in the ad account's currency
    META_ADS_SCHEDULER_ENABLED=false   # true: automatic start and result refresh, every 5 minutes

They apply when `META_ADAPTER=meta`. Pausing is never blocked by them.

A campaign also needs a Meta ads budget for its project in RealCRM's Budget page, for every month it runs.
Set an account spending limit in Meta Ads Manager too: it is the only limit RealCRM cannot get wrong.
Meta treats a daily budget as an average, so one day can cost more than it (not re-checked for this phase).

## The separate ads login

The Facebook Page (Reel) connection is not touched. Ads have their own login, token (stored encrypted) and
card on the Connections page. Add to the server `.env` yourself:

    META_ADS_LOGIN_CONFIG_ID=1705412627840474
    META_ADS_ALLOWED_ACCOUNT_IDS=act_1899866407709556
    META_ADS_LOGIN_CONFIG_SYSTEM_USER=false   # true if the configuration issues a system-user token

`META_ADS_ENABLED=true` is needed to connect. With `META_ADS_WRITES_ENABLED=false` nothing is created or activated.

## Meta dashboard

1. The app has the **Marketing API** product.
2. Configuration 1705412627840474 holds `ads_management` and `ads_read`.
3. Add `http://localhost:5173/connections/ads-callback` to **Valid OAuth Redirect URIs**, beside the Reel one.
4. The ad account is active, has a payment method and a spending limit, and is in the same business as the Page.
5. Connect the Facebook Page as before (ads are shown from it), then **Connect Ad Account**.
6. Leave "Require App Secret" (App Settings, Advanced) **off** for now: the ads calls send the proof, the older
   Page publishing calls do not.
7. Own ad account only: Standard access is enough. Clients' ad accounts need Advanced access (App Review, and
   business verification where Meta asks for it).
8. Lead campaigns need a lead form made in Meta; RealCRM asks for its ID.

## Limits

- One picture (PNG, JPG) or one video (MP4, MOV, up to 200 MB) per ad, saved in RealCRM.
- A video is not checked for Meta's processing before the ad is created. If Meta refuses it, use **Retry** later.
- Goals: website visits, awareness, lead form. "Conversions" needs a Meta Pixel and is refused.
- Location: all of India, or cities with a 25 to 80 km radius. No age, gender, interest or PIN code targeting.
- One ad account per organization, and one organization per ad account.
- The lead count uses Meta's `lead` action; compare it with Ads Manager on the first real campaign.
- Disconnecting the ad account is refused while a campaign is running.
- If Meta answers a create request with a timeout, a retry can leave an extra paused object in Ads Manager.
- Nothing here has been tried against real Meta. Field names come from Meta's v27.0 documentation; the video
  upload, the result fields and listing the ad account were not fully documented on the pages read, so the first
  real test should be a paused picture ad.
