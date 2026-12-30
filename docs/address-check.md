# Checking postal addresses

On a household's page in `/admin`, saving a changed address asks Google whether it exists. **Check address**
does the same for one that is already saved. The code is `src/lib/admin/address-check.ts`.

| Google says | What happens |
| --- | --- |
| It's right | It saves, marked "confirmed" |
| Something should be corrected | Both versions, side by side: **Use suggested** or **Keep as typed** |
| The building has apartments | Asks for the apartment, or **Save anyway** |
| Not found | Says what it didn't recognize: **Edit** or **Save anyway** |
| Nothing within 3 seconds, over the daily cap, or a country Google doesn't cover | It saves, and says it wasn't checked |

- The mark is forgotten when the address changes by any route, Claude and ChatGPT included.
- Outside the US, Google knows little about apartments, so the apartment isn't sent.
- **Privacy:** only the address is sent, never a name. Google may share it with USPS. Neither the address nor
  the answer is logged.
- Google's terms: show its name beside a suggestion, and keep a suggestion only once a person has accepted it.

## Turning it on

1. Make a key in Google Cloud that can only use the **Address Validation API**, and cap that API at 150
   requests a day. 5,000 a month are free.
2. Put it in Netlify as `GOOGLE_ADDRESS_KEY`: Functions scope, Production only, marked secret.
3. Deploy.

To turn it off, delete the variable and deploy. Everything else keeps working.
