#include "mc/runtime.hpp"
#include <csignal>
#include <cstdlib>
#include <fcntl.h>
#include <fstream>
#include <iostream>
#include <netinet/in.h>
#include <openssl/evp.h>
#include <poll.h>
#include <regex>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
// glibc 2.34 can close every descriptor from a number up in a spawned process.
#if defined(__GLIBC__) && !defined(MC_NO_CLOSEFROM)
#if __GLIBC_PREREQ(2, 34)
#define MC_CLOSEFROM
#endif
#endif
namespace mc {
namespace {
void valid(const string &id) {
    require(std::regex_match(id, std::regex("[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}")),
            "Invalid model alias");
}
// A helper keeps only standard input, output and error. The daemon's sockets don't close
// on exec, so a helper would otherwise hold the API and peer ports and its caller's
// connection, and a helper that outlives a killed daemon would keep the ports bound.
void standard_streams_only(posix_spawn_file_actions_t &files) {
#ifdef MC_CLOSEFROM
    posix_spawn_file_actions_addclosefrom_np(&files, 3);
#else
    // Mark each open descriptor close-on-exec instead. One that another thread opens in
    // the meantime is still inherited.
    (void)files;
    std::error_code e;
    for (auto &entry : fs::directory_iterator("/proc/self/fd", e))
        if (int fd = std::atoi(entry.path().filename().c_str()); fd > 2)
            if (int flags = fcntl(fd, F_GETFD); flags >= 0)
                fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
#endif
}
// The helpers sit beside the daemon's binary. Installing a new version over a running
// daemon replaces that file, and Linux then names the running one "<path> (deleted)".
// Its helpers are still at <path>.
fs::path tools() {
    string exe = fs::read_symlink("/proc/self/exe");
    const string deleted = " (deleted)";
    if (exe.ends_with(deleted))
        exe.resize(exe.size() - deleted.size());
    auto bin = fs::path(exe).parent_path();
    auto installed = bin.parent_path() / "share/mindcluster";
    return fs::exists(installed / "scripts/worker.py") ? installed : bin / "mindcluster-resources";
}
bool share_memory(const J &hw, const J &a, const J &b) {
    if (hw.value("unified", false))
        return true;
    for (auto &g : a.value("gpus", J::array({0})))
        for (auto &other : b.value("gpus", J::array({0})))
            if (g == other)
                return true;
    return false;
}
string benchmark_key(const J &w) {
    return sha(J{{"card", w.at("card")},
                 {"gpus", w.at("gpus")},
                 {"revision", w.value("revision", "")},
                 {"runtime", w.value("runtime", "")},
                 {"image", w.value("image", "")},
                 {"version", w.value("sglang_version", "")},
                 {"packages", w.value("environment", J::object()).value("packages_sha256", "")},
                 {"capacity", w.value("capacity", 1)},
                 {"tuning", w.value("tuning", J::object())}}
                   .dump());
}
} // namespace
bool Runtime::bindable(int port) {
    int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
        return true;
    int on = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof on);
    sockaddr_in address{};
    address.sin_family = AF_INET;
    address.sin_port = htons(uint16_t(port));
    bool free = port < 65536 && bind(fd, (sockaddr *)&address, sizeof address) == 0;
    close(fd);
    return free;
}
// A helper job's file holds its request, which can include a worker's key, then its result.
// The file is removed however the job ends.
J Runtime::invoke(const string &cmd, J spec, const string &job) {
    auto input = c.dir / ("job-" + random_id());
    struct Remove {
        fs::path path;
        ~Remove() {
            std::error_code ignored;
            fs::remove(path, ignored);
        }
    } remove{input};
    // What a download needs to copy from other machines, which it doesn't have to.
    if ((cmd == "deploy" || cmd == "download-run") && lenders && !exiting)
        spec["lenders"] = lenders();
    save(input, spec.dump());
    auto script = (tools() / "scripts/worker.py").string();
    const char *args[] = {"python3", script.c_str(), cmd.c_str(), input.c_str(), nullptr};
    posix_spawn_file_actions_t files;
    posix_spawn_file_actions_init(&files);
    standard_streams_only(files);
    pid_t pid;
    int err = posix_spawnp(&pid, "python3", &files, nullptr, const_cast<char **>(args), environ);
    posix_spawn_file_actions_destroy(&files);
    int status = 1;
    if (!err) {
        {
            std::lock_guard k(kids_mu);
            kids.insert(pid);
            if (!job.empty())
                helpers[job] = pid;
            if (exiting || halted.contains(job))
                kill(pid, SIGTERM);
        }
        // Wait without reaping first, so the pid cannot be reused while it is listed.
        siginfo_t info;
        while (waitid(P_PID, pid, &info, WEXITED | WNOWAIT) < 0 && errno == EINTR) {
        }
        {
            std::lock_guard k(kids_mu);
            kids.erase(pid);
            helpers.erase(job);
        }
        while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {
        }
    }
    // A helper killed while writing leaves a partial result.
    auto result = J::parse(read_file(input), nullptr, false);
    if (!result.is_object()) {
        status = status ? status : 1;
        result = J::object();
    }
    if (!err && status && result.value("invalid", false))
        throw Error(400, "invalid_request", result.at("error"));
    require(!err && !status, result.value("error", "Worker helper failed"), "runtime_error", 503);
    return result;
}
// Sends one request to the monitor helper and reads its one-line reply, starting the
// helper first if needed. A helper that is slow or gone is stopped, and the next call
// starts another.
J Runtime::ask_monitor(const J &request, int timeout_ms) {
    if (helper.pid < 0) {
        int to[2], from[2];
        require(pipe2(to, O_CLOEXEC) == 0, "Cannot start the monitor helper", "runtime_error", 503);
        if (pipe2(from, O_CLOEXEC) != 0) {
            close(to[0]);
            close(to[1]);
            throw Error(503, "runtime_error", "Cannot start the monitor helper");
        }
        posix_spawn_file_actions_t files;
        posix_spawn_file_actions_init(&files);
        posix_spawn_file_actions_adddup2(&files, to[0], 0);
        posix_spawn_file_actions_adddup2(&files, from[1], 1);
        standard_streams_only(files);
        auto script = (tools() / "scripts/worker.py").string();
        auto place = (c.dir / "monitor").string();
        const char *args[] = {"python3", script.c_str(), "monitor", place.c_str(), nullptr};
        pid_t pid;
        int err =
            posix_spawnp(&pid, "python3", &files, nullptr, const_cast<char **>(args), environ);
        posix_spawn_file_actions_destroy(&files);
        close(to[0]);
        close(from[1]);
        if (err) {
            close(to[1]);
            close(from[0]);
            throw Error(503, "runtime_error", "Cannot start the monitor helper");
        }
        helper = {pid, to[1], from[0], ""};
        std::lock_guard k(kids_mu);
        kids.insert(pid);
    }
    auto line = request.dump() + "\n";
    for (size_t sent = 0; sent < line.size();) {
        auto n = write(helper.to, line.data() + sent, line.size() - sent);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0) {
            close_monitor(true);
            throw Error(503, "runtime_error", "The monitor helper exited");
        }
        sent += n;
    }
    auto deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeout_ms);
    size_t end;
    while ((end = helper.unread.find('\n')) == string::npos) {
        auto left = std::chrono::duration_cast<std::chrono::milliseconds>(
                        deadline - std::chrono::steady_clock::now())
                        .count();
        if (left <= 0) {
            close_monitor(true);
            throw Error(503, "runtime_error", "The monitor helper timed out");
        }
        pollfd ready{helper.from, POLLIN, 0};
        if (poll(&ready, 1, int(left)) <= 0)
            continue;
        char chunk[65536];
        auto n = read(helper.from, chunk, sizeof chunk);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0) {
            close_monitor(true);
            throw Error(503, "runtime_error", "The monitor helper exited");
        }
        helper.unread.append(chunk, n);
    }
    auto reply = J::parse(helper.unread.substr(0, end));
    helper.unread.erase(0, end + 1);
    return reply;
}
// Closing its input ends the helper. A stuck one is killed with its children.
void Runtime::close_monitor(bool force) {
    if (helper.pid < 0)
        return;
    close(helper.to);
    close(helper.from);
    if (force) {
        kill(-helper.pid, SIGKILL);
        kill(helper.pid, SIGKILL);
    }
    while (waitpid(helper.pid, nullptr, 0) < 0 && errno == EINTR) {
    }
    {
        std::lock_guard k(kids_mu);
        kids.erase(helper.pid);
    }
    helper = {};
}
// Removes the files a killed daemon or helper can leave in the data directory: helper job
// files, and the temporary files of writes that never finished. The caller holds the data
// directory's lock, so no other daemon is using them.
static void remove_leftovers(const fs::path &dir) {
    static const std::regex job("job-[0-9a-f]{32}"), temporary(".+\\.[0-9a-f]{12}");
    int removed = 0;
    std::error_code e;
    for (auto &entry : fs::directory_iterator(dir, e)) {
        auto name = entry.path().filename().string();
        if (!entry.is_regular_file(e) || entry.is_symlink(e) ||
            !(std::regex_match(name, job) || std::regex_match(name, temporary)))
            continue;
        if (fs::remove(entry.path(), e))
            removed++;
    }
    if (removed)
        std::cerr << "Removed " << removed << " files left by an interrupted run\n";
}
Runtime::Runtime(const Config &cfg)
    : engine(cfg, [this](const string &job, J spec) { return invoke(job, std::move(spec)); }),
      c(cfg), performance(cfg.dir, tools() / "profiles/benchmarks.json"),
      evict_idle(std::max<int64_t>(0, c.options.value("evict_idle_ms", Performance::idle_floor))) {
    remove_leftovers(c.dir);
    auto file = c.dir / "workers.json";
    if (fs::exists(file))
        workers = J::parse(read_file(file));
    for (auto &w : workers) {
        w["active"] = 0;
        if (w["state"] == "provisioning" || w["state"] == "updating") {
            // The files of a deployment that was only starting or stopping are complete.
            if (w["state"] == "updating") {
                w["interrupted"] = true;
                w["stopped_at"] = now();
            }
            w["state"] = "failed";
            w["error"] = "Deployment interrupted";
        }
        if (w["state"] == "ready" || w["state"] == "unhealthy")
            w["state"] = "starting";
    }
    if (c.options.value("fake", false)) {
        string id = c.options.value("fake_model", "test-model");
        workers[id] = {{"id", id},
                       {"state", "ready"},
                       {"fake", true},
                       {"active", 0},
                       {"capacity", c.options.value("capacity", 8)},
                       {"schema", true},
                       {"gpus", J::array()}};
    }
    for (auto &w : c.options.value("workers", J::array())) {
        string id = w.at("id");
        valid(id);
        workers[id] = w;
        auto family = w.value("family", w.value("card", J::object()).value("family", ""));
        // "vlm" is how vision-language workers were configured before they became
        // text generation workers with `vision`.
        if (!family.empty() && !w.contains("chat_capable"))
            workers[id]["chat_capable"] = family == "llm" || family == "vlm";
        workers[id].update({{"external", true},
                            {"state", "starting"},
                            {"active", 0},
                            {"capacity", w.value("capacity", 16)},
                            {"schema", w.value("schema", id.find("gpt-oss") == string::npos)}});
    }
}
Runtime::~Runtime() {
    // A deployment can run for hours. Stop its helper rather than wait for it.
    // The helper unwinds, so a partial download resumes on the next deployment.
    exiting = true;
    {
        std::lock_guard k(kids_mu);
        for (auto pid : kids)
            kill(pid, SIGTERM);
    }
    for (auto &[id, task] : tasks)
        if (task.joinable())
            task.join();
    if (download_task.joinable())
        download_task.join();
    engine.finish();
    close_monitor(false);
}
void Runtime::persist() {
    J out = J::object();
    for (auto &[id, w] : workers.items())
        if (w.value("managed", false))
            out[id] = w;
    save(c.dir / "workers.json", out.dump());
}
void Runtime::confirm_member(const string &id, const string &group) {
    std::lock_guard l(mu);
    if (workers.contains(id) && workers.at(id).value("group_id", "") == group)
        activity[id].group_ready = true;
}
// The helper of a job unwinds as it does when the daemon exits: a server it started is
// stopped, and a partial download is kept. The caller holds `mu`.
void Runtime::halt(const string &id, const string &state, const string &why) {
    std::lock_guard k(kids_mu);
    // Stopping takes a while, and by then the other parts of the model have stopped too.
    if (state == "stopped" || !halted.contains(id))
        halted[id] = {state, why};
    if (auto helper = helpers.find(id); helper != helpers.end())
        kill(helper->second, SIGTERM);
}
void Runtime::abandon(const string &id, const string &group, const string &why) {
    std::lock_guard l(mu);
    if (!workers.contains(id) || workers.at(id).value("group_id", "") != group)
        return;
    if (auto job = jobs.find(id); job != jobs.end()) {
        if (job->second != "stop")
            halt(id, "failed", why);
        return;
    }
    if (workers.at(id)["state"] != "waiting")
        return;
    workers.at(id)["state"] = "failed";
    workers.at(id)["error"] = why;
    persist();
}
void Runtime::probe() {
    J view;
    {
        std::lock_guard l(mu);
        view = workers;
    }
    // One request to the long-lived helper samples the hardware and checks every worker
    // process that needs it.
    auto checked = [](const J &w) {
        if (w.value("fake", false) || !w.contains("url"))
            return false;
        auto state = w.value("state", "");
        if (w.value("rank", 0) > 0)
            return state == "member";
        return w.value("runtime", "") == "native" &&
               (state == "ready" || state == "starting" || state == "unhealthy");
    };
    J request = {{"hardware", true}, {"members", J::array()}};
    for (auto &[id, w] : view.items())
        if (checked(w))
            request["members"].push_back(w);
    J reply = J::object();
    try {
        reply = ask_monitor(request, 20000 + 6000 * int(request["members"].size()));
    } catch (...) {
    }
    engine.sample(reply.value("engine", J()));
    // Without an answer the process state is unknown, and nothing changes for it.
    auto alive = [&](const string &id) -> std::optional<bool> {
        auto members = reply.value("members", J::object());
        if (!members.contains(id) || !members.at(id).is_boolean())
            return std::nullopt;
        return members.at(id).get<bool>();
    };
    // Marks a worker whose process is gone. A part of a split model has its own reason, and
    // was only loading until the first part was ready.
    auto exited = [&](J &w, const string &fallback) {
        string id = w.at("id"), why = reply.value("reasons", J::object()).value(id, "");
        w["ran"] = w["state"] == "member" ? activity[id].group_ready : w["state"] != "starting";
        // It ended while this daemon wasn't running, as when the machine restarts. Nothing
        // says it's broken, so a request can start it again.
        if (w["state"] == "starting") {
            w["interrupted"] = true;
            w["stopped_at"] = now();
        }
        w["state"] = "failed";
        w["error"] = why.empty() ? fallback : why;
    };
    try {
        require(reply.contains("hardware"), "No hardware sample");
        auto stats = reply.at("hardware");
        std::lock_guard l(mu);
        hw = stats;
        sampled_at = now();
        if (reply.contains("library"))
            library = reply.at("library");
        for (auto &[id, w] : workers.items()) {
            auto &a = activity[id];
            if (a.before < 0)
                continue;
            int free = Performance::available(hw, w);
            if (free < 0)
                continue;
            int delta = a.before - free;
            a.peak = std::max(a.peak, delta);
            if ((w["state"] == "ready" || w["state"] == "member") && jobs.empty() && delta > 0 &&
                (w["state"] != "member" || a.group_ready)) {
                performance.memory(Performance::identity(hw, w), a.peak, delta,
                                   w["state"] == "ready" ? now() - a.launched : 0);
                a.before = -1;
            }
        }
        performance.flush();
    } catch (...) {
    }
    for (auto &[id, w] : view.items()) {
        if (w.value("fake", false) || !w.contains("url"))
            continue;
        if (w.value("rank", 0) > 0) {
            if (w["state"] == "member" && alive(id) == false) {
                std::lock_guard l(mu);
                if (workers.contains(id) && workers.at(id)["state"] == "member")
                    exited(workers.at(id), "SGLang exited");
            }
            continue;
        }
        auto state = w.value("state", "");
        if (state != "ready" && state != "starting" && state != "unhealthy")
            continue;
        if (w.value("runtime", "") == "native") {
            if (alive(id) == false) {
                std::lock_guard l(mu);
                if (workers.contains(id) && workers.at(id)["state"] == state)
                    exited(workers.at(id),
                           w.contains("members")
                               ? "SGLang exited"
                               : "Native process unavailable. Start or redeploy the worker.");
                continue;
            }
            // SGLang's /health queues a one-token generation. During a long
            // prefill that probe can time out while the scheduler is healthy.
            // Keep checking native process identity above during active leases.
            if (state == "ready" && w.value("active", 0) > 0)
                continue;
        }
        bool ok = false, missed = false;
        try {
            auto res = Client{w.at("url"), "", "", 1500}.send("GET", "/health");
            ok = res.status == 200;
        } catch (...) {
            missed = true;
        }
        std::lock_guard l(mu);
        if (!workers.contains(id) || workers[id]["state"] != state)
            continue;
        // A first inference may block the HTTP loop during kernel compilation.
        // Tolerate one missed reply from a ready worker. Explicit HTTP failures
        // and a dead native process still take it out of rotation immediately.
        if (missed && state == "ready" && missed_health.insert(id).second)
            continue;
        missed_health.erase(id);
        workers[id]["state"] = ok ? "ready" : "unhealthy";
    }
}
J Runtime::status() {
    std::lock_guard l(mu);
    J view = workers;
    for (auto &[id, w] : view.items()) {
        auto &a = activity[id];
        w["idle_ms"] = w.value("active", 0) ? 0 : std::max<int64_t>(0, now() - a.last);
        w["lease_epoch"] = a.epoch;
        w["instance"] = a.instance;
        if (auto key = replica_key(w); !key.empty())
            w["replica_key"] = key;
        if (!w.value("fake", false)) {
            auto key = Performance::identity(hw, w);
            w["performance"] = performance.lookup(key);
            w["required_mib"] = performance.required(key);
        }
    }
    return {{"hardware", hw},
            {"workers", view},
            {"busy", !jobs.empty() || reserved_until > now()},
            {"gateway", true},
            // The parts of a split model wait here until every machine can load its own.
            {"joint_start", true},
            {"name", c.name},
            // This machine's own desktop, so a list of keys can say which one it is.
            {"application", c.application},
            // Keeps each user's data apart, whichever machine an application calls.
            {"users", true},
            // Sends the checkpoints it has to other machines, on these addresses.
            {"lends", {{"port", c.peer_port}, {"bind", c.options.value("peer_bind", "127.0.0.1")}}},
            // Serves the Anthropic Messages API.
            {"messages", true},
            // Loads its models when a request names them, and which ones it has.
            {"loads", c.options.value("load_on_request", true)},
            {"evict_idle_ms", evict_idle},
            {"library", library},
            // Its SGLang, which any machine of the cluster can update.
            {"engine", engine.status()},
            {"hardware_sample_at", sampled_at},
            {"changed_at", changed_at},
            {"inference_totals",
             {{"started_at", started_at},
              {"requests", requests},
              {"failures", failures},
              {"tokens", output_tokens},
              {"first_samples", first_samples},
              {"first_total_ms", first_total},
              {"models", served}}}};
}
J Runtime::history() {
    // The checkpoints downloaded here, by the names of their folders, and the ones in
    // deployments, by the names they would have.
    J stored = J::array();
    std::error_code e;
    for (auto &entry : fs::directory_iterator(c.dir / "models", e))
        try {
            for (auto &key : J::parse(read_file(entry.path() / "checkpoints.json")))
                stored.push_back(key);
        } catch (const std::exception &) {
            // A built-in model, or a deployment from before this record.
        }
    for (auto &entry : fs::directory_iterator(c.dir / "hub", e))
        if (fs::exists(entry.path() / "manifest.json", e))
            stored.push_back(entry.path().filename().string());
    std::lock_guard l(mu);
    auto report = performance.report();
    report["stored"] = stored;
    return report;
}
J Runtime::plan(const J &peers, const J &request) {
    std::lock_guard l(mu);
    return performance.plan(peers, request);
}
J Runtime::card_plan(const J &peers, const J &request) {
    J query = request;
    query["peers"] = peers;
    query["local"] = c.id;
    auto plan = catalog("card-plan", query);
    std::lock_guard l(mu);
    performance.measured(plan, peers, request, c.id);
    return plan;
}
void Runtime::observe(const J &worker, bool large, bool success, double elapsed, double first,
                      int output, int bytes, int input, int cached, int status) {
    std::lock_guard l(mu);
    ++requests;
    if (!success)
        ++failures;
    if (success) {
        output_tokens += output;
        if (first >= 0) {
            ++first_samples;
            first_total += first;
        }
    }
    if (worker.value("fake", false))
        return;
    auto &own = served[worker.at("id").get<string>()];
    if (own.is_null())
        own = {{"requests", 0},
               {"failures", 0},
               {"tokens", 0},
               {"first_samples", 0},
               {"first_total_ms", 0.}};
    auto count = [&](const char *name, auto n) { own[name] = own[name].get<decltype(n)>() + n; };
    count("requests", int64_t(1));
    if (!success)
        count("failures", int64_t(1));
    else {
        count("tokens", int64_t(output));
        if (first >= 0) {
            count("first_samples", int64_t(1));
            count("first_total_ms", first);
        }
    }
    if (!success && worker.contains("card")) {
        auto &a = activity.at(worker.at("id").get<string>());
        if (worker.at("instance") == a.instance) {
            if (a.errors.size() == 20)
                a.errors.erase(a.errors.begin());
            a.errors.push_back({{"at", now()}, {"http_status", status}});
        }
    }
    performance.observe(Performance::identity(hw, worker),
                        Performance::bucket(large, worker.at("active")), success,
                        std::max(1., elapsed), first, output, bytes, input, cached);
}
J Runtime::acquire(const string &id, bool extraction) {
    std::lock_guard l(mu);
    require(workers.contains(id) && workers[id]["state"] == "ready", "Worker unavailable",
            "worker_unavailable", 503);
    auto &w = workers[id];
    int n = w.at("active");
    require(n < admission_limit(w.value("capacity", 1), extraction), "Worker at capacity",
            "capacity", 429);
    w["active"] = n + 1;
    activity[id].epoch = random_id();
    J lease = w;
    lease["instance"] = activity[id].instance;
    return lease;
}
J Runtime::worker_snapshot(const string &id) {
    std::lock_guard lock(mu);
    require(workers.contains(id) &&
                (workers.at(id)["state"] == "ready" || workers.at(id)["state"] == "draining"),
            "Worker unavailable", "worker_unavailable", 503);
    auto w = workers.at(id);
    w["instance"] = activity[id].instance;
    return w;
}
void Runtime::release(const string &id) {
    std::lock_guard l(mu);
    auto &w = workers.at(id);
    w["active"] = w.at("active").get<int>() - 1;
    activity[id].last = now();
}
void Runtime::deployment_defaults(J &spec, const string &release) {
    // Older clients specified an image before the runtime selector existed.
    const string kind = spec.value("runtime", spec.contains("image") ? "docker" : "native");
    require(kind == "native" || kind == "docker", "Expected native or docker runtime");
    spec["runtime"] = kind;
    if (kind == "docker") {
        require(!spec.contains("sglang_version") && !spec.contains("install"),
                "Native install settings conflict with Docker");
        return;
    }
    require(!spec.contains("image"), "An image requires the Docker runtime");
    spec["sglang_version"] =
        spec.value("sglang_version", spec.value("engine", "") == "omni" ? "0.3.0" : release);
    spec["install"] = spec.value("install", "auto");
    require(std::regex_match(spec.at("sglang_version").get<string>(),
                             std::regex(R"([0-9]+\.[0-9]+\.[0-9]+(\.post[0-9]+)?)")),
            "Specify an exact SGLang release");
    require(spec["install"] == "auto" || spec["install"] == "wheel" || spec["install"] == "source",
            "Expected auto, wheel or source");
}
string Runtime::replica_key(const J &worker) {
    if (!worker.value("managed", false) || worker.value("fake", false) ||
        worker.value("external", false) || worker.contains("members") ||
        worker.value("nodes", 1) != 1 || worker.value("gpus", J::array()).empty())
        return "";
    auto model = worker.value("card", J::object());
    // A stopped video process loses its job state. Leave its lifetime under operator control.
    if (model.value("family", "") == "diffusion-media" &&
        worker.value("media_kind", model.value("media_kind", "auto")) != "image")
        return "";
    auto revision = worker.value("revision", "");
    if (revision.size() != 40 || revision.find_first_not_of("0123456789abcdef") != string::npos)
        return "";
    J key = {{"gpu_count", worker.at("gpus").size()}};
    for (auto name : {"profile", "revision", "runtime", "image", "sglang_version", "pp", "card",
                      "tuning", "capacity", "schema", "media_kind"})
        if (worker.contains(name))
            key[name] = worker.at(name);
    return sha(key.dump());
}
J Runtime::catalog(const string &action, const J &request) {
    require(action == "cards" || action == "huggingface" || action == "card-plan",
            "Unknown catalog action");
    string operation = request.value("action", "");
    if (action == "cards" && (operation == "start-download" || operation == "resume-download")) {
        std::lock_guard lock(download_mu);
        require(active_download.empty(), "Pause or finish the active download first", "busy", 409);
        auto job = invoke(action, request);
        active_download = job.at("key");
        download_task = std::jthread([this, job] {
            try {
                invoke("download-run", job);
            } catch (...) {
                // The durable job is shown as interrupted if the helper exits early.
            }
            std::lock_guard lock(download_mu);
            active_download.clear();
        });
        return job;
    }
    if (action == "cards" && (operation == "downloads" || operation == "pause-download" ||
                              operation == "cancel-download")) {
        std::lock_guard lock(download_mu);
        auto query = request;
        query["active"] = active_download;
        return invoke(action, query);
    }
    return invoke(action, request);
}
J Runtime::worker_details(const J &request) {
    string id = request.at("id"), detail = request.at("detail");
    valid(id);
    require(detail == "logs" || detail == "weights" || detail == "speculation" ||
                detail == "performance",
            "Unknown worker detail");
    J spec, errors;
    {
        std::lock_guard lock(mu);
        require(workers.contains(id), "Worker not found", "not_found", 404);
        spec = workers.at(id);
        require(spec.value("managed", false) && spec.value("card", J::object()).value("id", "") ==
                                                    request.at("card_id").get<string>(),
                "Worker does not belong to this card", "not_found", 404);
        errors = activity[id].errors;
    }
    if (detail == "performance") {
        auto path = c.dir / "worker-benchmarks" / (id + ".json");
        if (fs::exists(path)) {
            auto record = J::parse(read_file(path), nullptr, false);
            if (record.is_object() && record.value("key", "") == benchmark_key(spec))
                return {{"benchmark", record.at("sample")}};
        }
        return J::object();
    }
    if (detail == "speculation" &&
        (spec.value("state", "") != "ready" || spec.at("card").value("draft", "").empty()))
        return J::object();
    spec["detail"] = detail;
    spec.erase("key");
    auto result = invoke("worker-details", spec);
    if (detail == "logs") {
        result["errors"] = errors;
        result["deployment_error"] = spec.value("error", "");
    }
    return result;
}
void Runtime::record_benchmark(const J &worker, J &sample) {
    string id = worker.at("id");
    valid(id);
    auto directory = c.dir / "worker-benchmarks";
    std::lock_guard lock(mu);
    sample["at"] = now();
    try {
        fs::create_directories(directory);
        save(directory / (id + ".json"),
             J{{"key", benchmark_key(worker)}, {"sample", sample}}.dump());
    } catch (const std::exception &) {
        sample["save_failed"] = true;
    }
}
// The worker's key stays inside the daemon and its helper.
J Runtime::manage(J spec) {
    auto result = change(std::move(spec));
    result.erase("key");
    return result;
}
J Runtime::change(J spec) {
    string cmd = spec.at("action"), id = spec.at("id");
    valid(id);
    // Validating a card spawns Python. Do it before taking the lock that every inference
    // request needs.
    J card;
    if (cmd == "deploy" && spec.value("profile", "") == "card") {
        require(!spec.value("import", false), "Deploy a card from Hugging Face");
        card = invoke("validate-card", spec.at("card"));
        string family = card.at("family");
        require(spec.value("nodes", 1) == 1 ||
                    !(family == "omni" || family == "tts" || family == "asr" || family == "audio" ||
                      family == "diffusion-media"),
                "Voice, music, omni, image and video models run on one machine");
    }
    std::lock_guard l(mu);
    // Taking a worker out of service doesn't wait for another worker's job, which can
    // take hours while it downloads.
    bool beside = cmd == "abort" || ((cmd == "stop" || cmd == "drain") && !jobs.contains(id));
    // The parts of a split model can be told to stop while they are being set up, because
    // each one holds its machine until the slowest is done.
    if (cmd == "stop" && jobs.contains(id) && workers.at(id).contains("members")) {
        if (jobs.at(id) != "stop")
            halt(id, "stopped", "");
        return workers.at(id);
    }
    require(jobs.empty() || beside, "Runtime job in progress", "busy", 409);
    string group = spec.value("group_id", "");
    if (reserved_until > now())
        require(!group.empty() && group == reservation, "Another deployment reserved this host",
                "busy", 409);
    // Requests leave a model that someone stopped alone, until someone starts it. The
    // loader and scaling unload with actions of their own, below.
    bool by_hand = cmd == "stop";
    if (cmd == "stop" && workers.contains(id) && workers.at(id)["state"] == "stopped") {
        // It may have been unloaded for another model until now.
        if (!workers.at(id).value("stopped_by_hand", false)) {
            workers.at(id)["stopped_by_hand"] = true;
            workers.at(id)["stopped_at"] = now();
            persist();
        }
        return workers.at(id);
    }
    if (cmd == "abort") {
        if (group == reservation)
            reserved_until = 0;
        return {{"released", true}};
    }
    if (cmd == "reserve") {
        auto need = performance.required(Performance::identity(hw, spec));
        auto free = Performance::available(hw, spec);
        require(!need || free < 0 || free >= need, "Insufficient memory for this rank",
                "insufficient_memory", 409);
        require(!group.empty() && (!workers.contains(id) || workers[id]["state"] == "stopped" ||
                                   workers[id]["state"] == "failed"),
                "Group requires a free alias", "busy", 409);
        for (auto &w : workers) {
            if (w["state"] == "stopped" || w["state"] == "failed")
                continue;
            for (auto &g : spec.at("gpus"))
                for (auto &other : w.value("gpus", J::array()))
                    require(g != other, "GPU reserved", "busy", 409);
            require(w.value("port", 0) != spec.value("port", 30000), "Port reserved", "busy", 409);
        }
        // SGLang's parts find each other at this port, and it takes the next few too.
        string meet = spec.value("rendezvous", "");
        if (auto colon = meet.rfind(':'); colon != string::npos) {
            int first = std::stoi(meet.substr(colon + 1));
            for (int port = first; port < first + 8; port++)
                require(bindable(port), "Port " + std::to_string(port) + " is in use",
                        "meeting_port", 409);
        }
        reservation = group;
        reserved_until = now() + 60000;
        return {{"reserved", true}};
    }
    if (cmd == "deploy" && spec.value("nodes", 1) > 1) {
        require(reserved_until > now() && group == reservation, "Group reservation expired",
                "expired", 409);
        reserved_until = 0;
    }
    J prev = workers.value(id, J::object());
    require(prev.empty() || prev.value("managed", false), "Cannot modify test or external workers");
    if (cmd == "auto-start" || cmd == "auto-stop") {
        auto key = replica_key(prev);
        require(!key.empty() && key == spec.value("replica_key", "") &&
                    spec.value("lease_epoch", "") == activity[id].epoch,
                "Replica changed since scheduling", "busy", 409);
        if (cmd == "auto-start") {
            int need = std::max(spec.value("required_mib", 0),
                                performance.required(Performance::identity(hw, prev)));
            require(prev.at("state") == "stopped" && now() - sampled_at < 15000 && need > 0 &&
                        Performance::available(hw, prev) >= need,
                    "Replica needs a fresh memory reading and enough free memory",
                    "insufficient_memory", 409);
            cmd = "start";
        } else {
            require(prev.at("state") == "ready" && prev.value("active", 0) == 0 &&
                        !prev.value("pinned", false) &&
                        now() - activity[id].last >=
                            std::max(10000LL, spec.value("idle_ms", 10000LL)),
                    "Replica is active, pinned, or recently used", "busy", 409);
            cmd = "stop";
        }
    }
    if (cmd == "evict") {
        require(!prev.empty() &&
                    Performance::evictable(prev, now() - activity[id].last, evict_idle) &&
                    spec.value("lease_epoch", "") == activity[id].epoch,
                "Worker is protected, recently used, or changed since planning", "busy", 409);
        // Under the same lock as acquire(), stop admission before starting the helper.
        cmd = "stop";
    }
    if (cmd == "drain") {
        require(!prev.empty(), "Unknown model");
        workers[id]["state"] = "draining";
        persist();
        return workers[id];
    }
    require(prev.value("active", 0) == 0, "Drain active requests before changing a worker", "busy",
            409);
    if (cmd == "deploy") {
        auto profile = spec.value("profile", "");
        require(profile == "qwen3" || profile == "qwen3-small" || profile == "gpt-oss" ||
                    profile == "card",
                "Unsupported profile");
        spec.erase("engine");
        spec.erase("chat_capable");
        // The worker helper reads these from the checkpoint at launch.
        spec.erase("vision");
        spec.erase("image_options");
        spec.erase("chat_options");
        if (profile == "card") {
            string family = card.at("family");
            spec["revision"] = card.at("revision");
            spec["card"] = card;
            // The card is validated, so a vision-language card is "llm" by now.
            spec["chat_capable"] = family == "llm";
            if (family == "diffusion-media")
                spec["engine"] = "diffusion";
            if (family == "omni" || family == "tts" || family == "asr" || family == "audio")
                spec["engine"] = "omni";
            if (spec.contains("engine"))
                require(!spec.contains("image") && spec.value("runtime", "native") == "native" &&
                            spec.value("install", "auto") != "source",
                        "Omni and Diffusion require a native package installation");
        } else {
            require(!spec.contains("card"), "Choose the card profile for a custom deployment");
        }
        deployment_defaults(spec, engine.version());
        bool small = profile == "qwen3-small" ||
                     (profile == "card" && spec.at("card").at("repo") == "Qwen/Qwen3-0.6B");
        int capacity = spec.value("capacity", small || profile == "gpt-oss" ? 8 : 16);
        require(capacity > 0, "Capacity must be positive");
        require(!small || capacity <= 8, "Small profile supports up to 8 requests");
        spec["state"] = "provisioning";
        spec["managed"] = true;
        // The worker answers only requests with this key, so other local accounts
        // can't reach it past application keys and tenant isolation.
        spec["key"] = random_id("", 32);
        spec["active"] = 0;
        spec["capacity"] = capacity;
        // The helper goes by the card's own limit, so the record says the same if it fails.
        if (auto tuning = spec.value("tuning", J::object()); profile == "card")
            if (auto most = tuning.find("concurrency");
                most != tuning.end() && most->is_number_integer() && *most > 0 && *most <= 256)
                spec["capacity"] = *most;
        spec["gpus"] = spec.value("gpus", J::array({0}));
        if (profile == "card")
            spec["replacing_live"] =
                !prev.empty() && prev.value("gpus", J::array()) == spec["gpus"] &&
                (prev.value("state", "") == "ready" || prev.value("state", "") == "draining");
        require(spec["gpus"].is_array() && !spec["gpus"].empty() &&
                    std::all_of(
                        spec["gpus"].begin(), spec["gpus"].end(),
                        [](const J &g) { return g.is_number_integer() && g >= 0 && g <= 65535; }),
                "Invalid GPU indices");
        require(!spec.contains("pinned") || spec["pinned"].is_boolean(), "Invalid pin");
        spec["port"] = spec.value("port", 30000);
        require(spec.at("port").is_number_integer() && spec.at("port") >= 1024 &&
                    spec.at("port") < 65536,
                "Invalid port");
        spec["url"] = "http://127.0.0.1:" + std::to_string(spec["port"].get<int>());
        require(!spec.contains("fake") && !spec.contains("external"), "Invalid deployment options");
    } else {
        require(!prev.empty(), "Unknown model");
        // Every machine is ready to load its part of this split model.
        if (cmd == "start" && prev["state"] == "waiting" && group == prev.value("group_id", ""))
            cmd = "load";
        if (cmd == "start")
            require(prev["state"] == "stopped" || prev["state"] == "failed",
                    "Worker already running", "busy", 409);
        require(cmd == "stop" || cmd == "start" || cmd == "load" || cmd == "rollback",
                "Invalid lifecycle action");
        spec = prev;
        spec["state"] = "updating";
        // A worker deployed before keys existed gets one when it next starts.
        if (cmd != "stop" && !spec.contains("key"))
            spec["key"] = random_id("", 32);
    }
    if (cmd != "stop")
        for (auto &[name, w] : workers.items()) {
            if (name == id || w["state"] == "stopped" || w["state"] == "failed" ||
                w["state"] == "staged")
                continue;
            require(w.value("port", 0) != spec.at("port").get<int>(), "Port reserved", "busy", 409);
            for (auto &g : spec.at("gpus"))
                for (auto &other : w.value("gpus", J::array()))
                    require(g != other, "GPU reserved", "busy", 409);
        }
    if (cmd == "stop")
        // The memory this frees would be counted as used by a launch still being measured.
        for (auto &[other, sample] : activity)
            if (other != id && sample.before >= 0 && workers.contains(other) &&
                share_memory(hw, workers.at(other), prev))
                sample.before = -1;
    auto &a = activity[id];
    bool unloaded = prev.empty() || prev["state"] == "stopped" || prev["state"] == "failed" ||
                    prev["state"] == "waiting";
    bool launches = cmd == "deploy" || cmd == "start" || cmd == "load";
    int free = Performance::available(hw, spec);
    if (unloaded && launches) {
        int need = performance.required(Performance::identity(hw, spec));
        require(!need || free < 0 || free >= need, "Insufficient memory for this deployment",
                "insufficient_memory", 409);
    }
    a = Activity{};
    if (unloaded && launches) {
        a.before = free;
        a.launched = now();
    }
    missed_health.erase(id);
    spec.erase("error");
    spec.erase("ran");
    spec.erase("interrupted");
    spec.erase("stopped_by_hand");
    spec.erase("stopped_at");
    if (cmd == "stop")
        spec["stopped_at"] = now();
    if (by_hand)
        spec["stopped_by_hand"] = true;
    workers[id] = spec;
    persist();
    jobs[id] = cmd;
    // The checks above need a measurement. Without one the helper makes an estimate, once
    // the worker this replaces has stopped and the checkpoint's size is known.
    bool first = launches && !performance.required(Performance::identity(hw, spec));
    // Other machines go by the state of this part, so a failure can't bring back the
    // stopped deployment it was replacing.
    bool part = spec.value("nodes", 1) > 1 && launches;
    // A deployment that fails goes back to the one it replaces only if that one can run.
    // One that never started, that has failed or that needs other machines can't, and then
    // the record keeps the settings just tried.
    bool split = prev.value("nodes", 1) > 1;
    bool broken = !prev.empty() && prev["state"] == "failed" && !prev.value("interrupted", false);
    bool own = prev.empty() || part ||
               (cmd == "deploy" && unloaded &&
                (split || broken || !fs::exists(c.dir / "models" / id / "deployment.json")));
    // One that ended after it had been running may still start again.
    bool restore = !split && (!broken || prev.value("ran", false));
    // A finished helper for this worker has left the lock, so replacing it joins at once.
    tasks[id] = std::jthread([this, spec, cmd, id, prev, first, own, restore] {
        J result;
        try {
            J job = spec;
            if (first)
                job["first_launch"] = true;
            // A stop hands the record back as it was sent.
            if (!restore && cmd != "stop")
                job["restore"] = false;
            result = invoke(cmd, std::move(job), id);
            // The one it replaced didn't start again either.
            if (own && result.value("state", "") == "failed")
                throw std::runtime_error(result.value("error", ""));
        } catch (const std::exception &e) {
            result = own ? spec : prev;
            result.erase("interrupted");
            result["error"] = e.what();
            result["state"] = own ? "failed" : prev.value("state", "failed");
        }
        std::unique_lock g(mu);
        auto told = [&] {
            std::lock_guard k(kids_mu);
            return halted.contains(id);
        };
        if (told()) {
            // It may have finished before it heard, with its server running.
            g.unlock();
            try {
                invoke("stop", result);
            } catch (const std::exception &) {
            }
            g.lock();
            std::lock_guard k(kids_mu);
            auto [state, why] = halted.at(id);
            halted.erase(id);
            result = spec;
            result["state"] = state;
            if (!why.empty())
                result["error"] = why;
        }
        workers[id] = result;
        activity[id].last = now();
        if (result.contains("error"))
            activity[id].before = -1;
        jobs.erase(id);
        changed_at = now();
        try {
            persist();
        } catch (...) {
            workers[id]["error"] = "Unable to persist worker configuration";
        }
    });
    return spec;
}
// Only manifest-listed immutable files may be served through the peer endpoint.
J Runtime::artifact(const J &q) {
    string id = q.at("id");
    valid(id);
    auto root = c.dir / "models" / id;
    J meta = J::parse(read_file(root / "manifest.json"));
    require(!meta.contains("parts"), "Deploy model cards from Hugging Face");
    if (!q.contains("file"))
        return meta;
    auto name = q.at("file").get<string>();
    require(meta.at("files").contains(name), "Unknown file");
    std::ifstream in(root / "weights" / name, std::ios::binary);
    in.seekg(q.at("offset").get<int64_t>());
    string buf(768 * 1024, 0);
    in.read(buf.data(), buf.size());
    auto n = in.gcount();
    require(n > 0, "File read failed");
    string encoded(4 * ((n + 2) / 3) + 1, 0);
    encoded.resize(
        EVP_EncodeBlock((unsigned char *)encoded.data(), (unsigned char *)buf.data(), n));
    return {{"data", encoded}};
}
// Sends up to `length` bytes of a model file from `offset`, raw, as they are read.
void Runtime::artifact_data(const J &q, const WireSink &out) {
    string id = q.at("id");
    valid(id);
    auto root = c.dir / "models" / id;
    J meta = J::parse(read_file(root / "manifest.json"));
    require(!meta.contains("parts"), "Deploy model cards from Hugging Face");
    auto name = q.at("file").get<string>();
    require(meta.at("files").contains(name), "Unknown file");
    int64_t size = meta.at("files").at(name).at("size"), offset = q.at("offset"),
            length = q.at("length");
    require(offset >= 0 && offset < size && length > 0, "Invalid artifact range");
    std::ifstream in(root / "weights" / name, std::ios::binary);
    in.seekg(offset);
    auto left = std::min(length, size - offset);
    string buf(1024 * 1024, 0);
    const Headers type{{"Content-Type", "application/octet-stream"}};
    while (left > 0) {
        if (exiting)
            throw Error(503, "stopping", "Stopped because the daemon exited");
        in.read(buf.data(), std::min<int64_t>(buf.size(), left));
        auto n = in.gcount();
        // An error after the first bytes ends the stream without its last chunk.
        require(n > 0, "File read failed");
        out(200, type, std::string_view(buf.data(), n));
        left -= n;
    }
}
J Runtime::checkpoint(const J &q) {
    string key = q.at("key");
    require(std::regex_match(key, std::regex("[a-f0-9]{64}")), "Invalid checkpoint");
    auto found = invoke("checkpoint", {{"key", key}});
    require(found.contains("folder"), "This machine doesn't have that checkpoint", "not_found",
            404);
    J files = found.at("files");
    std::lock_guard l(lent_mu);
    lent[key] = std::move(found);
    return {{"files", files}};
}
// Sends a file of a checkpoint from `offset` to its end, raw, as it is read.
void Runtime::checkpoint_data(const J &q, const WireSink &out) {
    string key = q.at("key"), name = q.at("file");
    fs::path path;
    int64_t size = 0, offset = q.at("offset");
    {
        // Only the files that the helper listed can be read.
        std::lock_guard l(lent_mu);
        auto entry = lent.find(key);
        require(entry != lent.end() && entry->second.at("files").contains(name), "Unknown file",
                "not_found", 404);
        path = c.dir / entry->second.at("folder").get<string>() / "weights" / name;
        size = entry->second.at("files").at(name).at("size");
    }
    require(offset >= 0 && offset < size, "Invalid file range");
    struct File {
        int fd;
        ~File() {
            if (fd >= 0)
                close(fd);
        }
    } file{open(path.c_str(), O_RDONLY | O_CLOEXEC)};
    // It may have been removed or replaced since it was listed.
    struct stat info {};
    require(file.fd >= 0 && fstat(file.fd, &info) == 0 && info.st_size == size, "Unknown file",
            "not_found", 404);
    posix_fadvise(file.fd, offset, 0, POSIX_FADV_SEQUENTIAL);
    string buf(1024 * 1024, 0);
    const Headers type{{"Content-Type", "application/octet-stream"}};
    for (int64_t kept = offset; offset < size;) {
        if (exiting)
            throw Error(503, "stopping", "Stopped because the daemon exited");
        auto n = pread(file.fd, buf.data(), buf.size(), offset);
        if (n < 0 && errno == EINTR)
            continue;
        // An error after the first bytes ends the stream without its last chunk.
        require(n > 0, "File read failed");
        out(200, type, std::string_view(buf.data(), n));
        offset += n;
        // Copies of a whole model in memory would crowd out one that's running here.
        if (offset - kept >= (64 << 20) || offset == size) {
            posix_fadvise(file.fd, kept, offset - kept, POSIX_FADV_DONTNEED);
            kept = offset;
        }
    }
}
void Runtime::transfer(const Client &client, const string &id) {
    valid(id);
    auto dest = c.dir / "imports" / id;
    fs::create_directories(dest / "weights");
    J m = client.call("/artifact", {{"id", id}});
    auto expected = (dest / "expected.json");
    if (fs::exists(expected) && read_file(expected) != m.dump()) {
        fs::rename(dest, dest.string() + "-" + random_id("partial_", 6));
        fs::create_directories(dest / "weights");
    }
    save(expected, m.dump());
    // Each request streams up to this many raw bytes to disk. Peers before this version
    // only send base64 chunks of 768 KiB, one request each.
    constexpr uint64_t range = 64 << 20;
    bool raw = true;
    auto stream = client;
    stream.timeout = 30000;
    stream.idle = 60000;
    for (auto &[file, info] : m.at("files").items()) {
        require(!file.empty() && file[0] != '/' && file.find("..") == string::npos,
                "Invalid artifact path");
        auto path = dest / "weights" / file;
        fs::create_directories(path.parent_path());
        uint64_t size = info.at("size"), pos = fs::exists(path) ? fs::file_size(path) : 0;
        std::ofstream f(path, std::ios::binary | std::ios::app);
        auto write = [&](std::string_view bytes) {
            require(!bytes.empty() && pos + bytes.size() <= size, "Invalid artifact chunk");
            f.write(bytes.data(), bytes.size());
            if (!f)
                throw Error(500, "disk", "Write failed");
            pos += bytes.size();
        };
        while (pos < size) {
            if (exiting)
                throw Error(503, "stopping", "Stopped because the daemon exited");
            if (raw) {
                auto start = pos;
                J ask{{"id", id},
                      {"file", file},
                      {"offset", pos},
                      {"length", std::min(size - pos, range)}};
                auto reply = stream.forward(
                    "POST", "/artifact-data", ask.dump(), "application/json",
                    [&](int, const Headers &, std::string_view bytes) {
                        if (exiting)
                            throw Error(503, "stopping", "Stopped because the daemon exited");
                        write(bytes);
                    });
                auto error = J::parse(reply.bytes, nullptr, false);
                auto detail = error.is_object() ? error.value("error", J::object()) : J::object();
                if (!detail.is_object())
                    detail = J::object();
                if (reply.status == 404 && detail.value("code", "") == "not_found") {
                    raw = false;
                    continue;
                }
                if (reply.status >= 400)
                    throw Error(reply.status, detail.value("code", "upstream_error"),
                                detail.value("message", "Request failed"));
                require(pos > start, "Invalid artifact chunk");
                continue;
            }
            auto data = client.call("/artifact", {{"id", id}, {"file", file}, {"offset", pos}})
                            .at("data")
                            .get<string>();
            string decoded(data.size(), 0);
            int n = EVP_DecodeBlock((unsigned char *)decoded.data(), (unsigned char *)data.data(),
                                    data.size());
            n -= data.ends_with("==") ? 2 : data.ends_with("=") ? 1 : 0;
            require(n > 0, "Invalid artifact chunk");
            write(std::string_view(decoded.data(), n));
        }
    }
    save(dest / "manifest.json", m.dump());
    invoke("verify", {{"id", id}});
}
} // namespace mc
