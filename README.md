# cardcom-mcp

מחבר MCP לקארדקום (API v11). פרטי הגישה נשמרים רק במשתני סביבה ב-Render.

## משתני סביבה (להזין ב-Render → Environment)
| משתנה | ערך |
|---|---|
| CARDCOM_TERMINAL | מספר המסוף |
| CARDCOM_API_NAME | שם ה-API |
| CARDCOM_API_PASSWORD | סיסמת ה-API (לזיכויים, דוחות ומסמכים) |
| MCP_SECRET | מחרוזת אקראית ארוכה (לפחות 24 תווים) |

## Render
- Build: `npm install`
- Start: `npm start`

## חיבור ל-Claude
claude.ai → Settings → Connectors → Add custom connector, כתובת:
`https://<שם-השירות>.onrender.com/mcp/<MCP_SECRET>`

הכתובת כוללת את הסוד: אל תשתפו אותה.
