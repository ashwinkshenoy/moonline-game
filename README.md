<p align="center">
  <img src="assets/moonline-favicon.png" width="64" height="64" alt="Moonline rover icon">
</p>

<h1 align="center">Moonline</h1>

[Play Moonline](http://ashwinshenoy.com/moonline-game)

![Moonline rover on a lunar hillside, with the dashboard and drive controls visible](assets/moonline-screenshot.png)

Drive a lunar rover across an endless route of hills and craters. Collect battery packs to stay powered and beat your saved distance record.

Hold **Space**, **↑**, or **→** to drive forward. Hold **↓** or **←** to reverse. On mobile, hold the left side to reverse or the right side to drive forward. Release to slow down.

## Google Analytics

1. In GA4, open **Admin → Data streams**, create or select a web stream for the site, and copy its [Measurement ID](https://support.google.com/analytics/answer/12270356). Enter it in `data-measurement-id` on the analytics script in [index.html](index.html). A blank ID leaves analytics off.
2. Deploy the site, then open Moonline with [Google Tag Assistant](https://support.google.com/analytics/answer/7201382) and check **Admin → DebugView**. Start a run, collect a battery pack, then press Restart. You should see a `post_score` event with the farthest distance reached in meters.
3. To group clicks by button in GA4 reports, [create an event-scoped custom dimension](https://support.google.com/analytics/answer/14239696) for the `control` parameter. Use `input_method` if you also want to break down touch, mouse, and keyboard use.

| Event | What it records |
| --- | --- |
| `game_click` | A button press, drive or reverse hold, or developer link click. Includes `control` and `input_method`. |
| `game_start`, `game_end` | The first drive input and the end of a run. End events include `score`, `battery_packs`, and `reason`. |
| `post_score` | The farthest distance of a run in whole meters. Posts at kilometer milestones, on finish or restart, and when the page is hidden, without repeating the same score in a run. |
| `battery_pack_collected`, `meteor_impact`, `mission_briefing`, `south_pole_warning`, `lunar_eclipse` | Events along the route with their distance in meters. |

For the highest recorded score across visitors, [link GA4 to BigQuery](https://support.google.com/analytics/answer/9823238) and enable daily export. Replace the project and numeric GA4 property ID in this query. [GA4 export schema](https://support.google.com/analytics/answer/7029846)

```sql
SELECT MAX((
  SELECT value.int_value
  FROM UNNEST(event_params)
  WHERE key = 'score'
)) AS highest_distance_m
FROM `your-project.analytics_123456789.events_*`
WHERE _TABLE_SUFFIX BETWEEN '00000000' AND '99999999'
  AND event_name = 'post_score'
  AND EXISTS (
    SELECT 1
    FROM UNNEST(event_params)
    WHERE key = 'game_name' AND value.string_value = 'moonline'
  );
```
