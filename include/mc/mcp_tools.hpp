#pragma once
#include "core.hpp"

namespace mc {
bool mcp_endpoint(const string &);
class McpTools {
    Client client;
    string version, session;
    int next = 0;
    void open();
    J request(const string &method, J params, bool notification = false, bool reopened = false);

  public:
    McpTools(const Config &, const J &server);
    ~McpTools();
    J list();
    J call(const string &, const J &);
};
} // namespace mc
