#pragma once
#include "core.hpp"

namespace mc {
// Local, content-free observations. Runtime serializes mutations with its worker lock.
struct Performance {
    explicit Performance(const fs::path &dir, const fs::path &catalog);
    ~Performance();
    static J identity(const J &hw, const J &worker);
    static int available(const J &hw, const J &worker);
    static string bucket(bool large, int active);
    // How long a model goes unused before it may be unloaded for another, unless the
    // machine's `evict_idle_ms` says otherwise.
    static constexpr int64_t idle_floor = 60000;
    static bool evictable(const J &worker, int64_t idle_ms, int64_t floor = idle_floor);
    void observe(const J &key, const string &bucket, bool success, double elapsed, double first,
                 int output, int bytes, int input, int cached);
    void memory(const J &key, int peak, int resident, int64_t startup);
    void flush() noexcept;
    J report() const;
    J lookup(const J &key) const;
    int required(const J &key) const;
    J plan(const J &peers, const J &request) const;
    // Applies what each machine measured to a library model's plan.
    void measured(J &plan, const J &peers, const J &request, const string &local) const;

  private:
    fs::path file;
    J records = J::object(), seeds = J::object();
    bool dirty = false, storage_error = false;
    J &entry(const J &key);
    J baseline(const J &key) const;
};
} // namespace mc
