package com.huskydg.magicv2ray;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Hourly subscription auto-update for non-root mode (root mode: subupdate.c in the daemon). Runs whether or not the
 * VPN is on and survives a reboot. Downloads directly first, then through xray's loopback SOCKS5 inbound.
 */
public class SubUpdateJobService extends JobService {

    private static final int JOB_ID = 0x4d57;
    private static final long PERIOD_MS = TimeUnit.HOURS.toMillis(1);
    private static final AtomicBoolean running = new AtomicBoolean();

    private volatile boolean stopped;

    /** Makes the periodic job match the run mode. Safe to call often: an existing job keeps its schedule. */
    static void syncJob(Context c) {
        try {
            JobScheduler js = (JobScheduler) c.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            if (!RunMode.isNonRoot(c)) {
                js.cancel(JOB_ID);
                return;
            }
            if (js.getPendingJob(JOB_ID) != null) return;
            js.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(c, SubUpdateJobService.class))
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPeriodic(PERIOD_MS)
                    .setPersisted(true)                 // needs RECEIVE_BOOT_COMPLETED (manifest)
                    .build());
        } catch (RuntimeException e) {
            Log.w("SubUpdate", "cannot schedule: " + e.getMessage());
        }
    }

    @Override
    public boolean onStartJob(final JobParameters params) {
        HttpBridge.useCurl(this);
        if (!RunMode.isNonRoot(this)) {
            syncJob(this);                      // cancels the job
            return false;
        }
        if (!running.compareAndSet(false, true)) return false;
        stopped = false;
        final Context app = getApplicationContext();
        new Thread(() -> {
            try {
                SubUpdater.updateAll(NonRootEnv.datadir(app), url -> fetch(app, url), () -> stopped);
            } catch (IOException | RuntimeException e) {
                Log.w("SubUpdate", "update failed: " + e.getMessage());
            } finally {
                running.set(false);
                jobFinished(params, false);
            }
        }, "mv-sub-update").start();
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        stopped = true;
        return false;                           // the next period tries again
    }

    private static String fetch(Context c, String url) {
        String body = request(url, "");
        if (body != null) return body;
        return VpnController.isRunning() ? request(url, NonRootEnv.socksLoopback(c)) : null;
    }

    private static String request(String url, String socks) {
        try {
            JSONObject o = new JSONObject()
                    .put("url", url)
                    .put("schemes", "http,https")
                    .put("socks", socks)
                    .put("timeoutMs", 40_000)
                    .put("maxBytes", 16 << 20)
                    .put("headers", new JSONObject().put("User-Agent", "v2rayNG/2.2.3"));
            HttpBridge.Reply r = HttpBridge.request(o.toString());
            return r.code == 0 && !r.body.isEmpty() ? r.body : null;
        } catch (JSONException e) {
            return null;
        }
    }
}
