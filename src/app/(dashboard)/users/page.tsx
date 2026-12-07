"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { UserPlus, Shield, Users, Briefcase, Search, Leaf } from "lucide-react";

type User = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: string;
  department: string | null;
  isActive: boolean;
  createdAt: string;
};

type CurrentUser = {
  id: string;
  role: string;
};

const ROLE_CONFIG: Record<string, { label: string; bg: string; text: string; icon: React.ElementType }> = {
  admin: { label: "roles.admin", bg: "bg-rose-pale", text: "text-rose-muted", icon: Shield },
  project_manager: { label: "roles.project_manager", bg: "bg-sage-pale", text: "text-primary", icon: Briefcase },
  team_member: { label: "roles.team_member", bg: "bg-lavender-pale", text: "text-lavender", icon: Users },
  donor: { label: "roles.donor", bg: "bg-amber-pale", text: "text-amber-warm", icon: Users },
};

export default function UsersPage() {
  const { t } = useTranslation();
  const router = useRouter();
  const [users, setUsers] = useState<User[]>([]);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [actionError, setActionError] = useState("");
  const [pendingUserId, setPendingUserId] = useState<string | null>(null);

  const [form, setForm] = useState({
    firstName: "",
    lastName: "",
    email: "",
    password: "",
    role: "team_member",
    department: "",
  });

  const fetchUsers = useCallback(async () => {
    try {
      const res = await fetch("/api/users");
      const data = await res.json();
      if (data.users) setUsers(data.users);
    } catch {
      // fail silently
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((res) => res.json())
      .then((data) => {
        if (!data.user || data.user.role !== "admin") {
          router.push("/dashboard");
          return;
        }
        setCurrentUser(data.user);
      });
    fetchUsers();
  }, [fetchUsers, router]);

  function resetForm() {
    setForm({ firstName: "", lastName: "", email: "", password: "", role: "team_member", department: "" });
    setError("");
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError("");

    try {
      const res = await fetch("/api/users", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          email: form.email.trim().toLowerCase(),
          password: form.password,
          role: form.role,
          department: form.department.trim() || undefined,
        }),
      });

      const data = await res.json();

      if (!res.ok) {
        setError(data.error || t("site.failed_to_create_user"));
        return;
      }

      setDialogOpen(false);
      resetForm();
      fetchUsers();
    } catch {
      setError(t("site.network_error_please_try_again"));
    } finally {
      setSubmitting(false);
    }
  }

  function userName(user: User) {
    return `${user.firstName} ${user.lastName}`;
  }

  async function updateUser(user: User, changes: { role?: string; isActive?: boolean }) {
    setPendingUserId(user.id);
    setActionError("");
    try {
      const res = await fetch(`/api/users/${user.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        setActionError(data?.error || t("site.failed_to_update_user", { defaultValue: "Failed to update user" }));
        return;
      }
      setUsers((current) => current.map((u) => (u.id === user.id ? { ...u, ...data.user } : u)));
    } catch {
      setActionError(t("site.network_error_please_try_again"));
    } finally {
      setPendingUserId(null);
    }
  }

  function handleRoleChange(user: User, role: string) {
    if (role === user.role) return;
    const roleLabel = ROLE_CONFIG[role] ? t(ROLE_CONFIG[role].label) : role;
    if (!confirm(t("site.confirm_change_user_role", {
      defaultValue: "Change {{name}}'s role to {{role}}? They will be signed out of all sessions.",
      name: userName(user),
      role: roleLabel,
    }))) return;
    void updateUser(user, { role });
  }

  function handleToggleActive(user: User) {
    const message = user.isActive
      ? t("site.confirm_deactivate_user", {
          defaultValue: "Deactivate {{name}}? They will be signed out and won't be able to log in.",
          name: userName(user),
        })
      : t("site.confirm_activate_user", {
          defaultValue: "Reactivate {{name}}? They will be able to log in again.",
          name: userName(user),
        });
    if (!confirm(message)) return;
    void updateUser(user, { isActive: !user.isActive });
  }

  const isAdmin = currentUser?.role === "admin";

  const filteredUsers = users.filter((user) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    const fullName = `${user.firstName} ${user.lastName}`.toLowerCase();
    const roleLabel = (ROLE_CONFIG[user.role] ? t(ROLE_CONFIG[user.role].label) : user.role).toLowerCase();
    return (
      fullName.includes(q) ||
      user.email.toLowerCase().includes(q) ||
      roleLabel.includes(q) ||
      user.role.toLowerCase().includes(q) ||
      (user.department?.toLowerCase().includes(q) ?? false)
    );
  });

  if (loading || !currentUser) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <Leaf className="h-6 w-6 animate-pulse text-primary" />
          <p className="text-sm text-muted-foreground">{t("site.loading_users")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 lg:p-10">
      <header className="mb-8">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="font-serif text-3xl lg:text-4xl text-foreground mb-2">{t("site.user_management")}</h1>
            <p className="text-sm text-muted-foreground">
              {t(users.length === 1 ? "site.users_registered_count_one" : "site.users_registered_count_other", { count: users.length })}
            </p>
          </div>

          <Dialog open={dialogOpen} onOpenChange={(open) => { setDialogOpen(open); if (!open) resetForm(); }}>
            <DialogTrigger asChild>
              <Button className="rounded-xl shrink-0">
                <UserPlus className="h-4 w-4 mr-2" />
                {t("site.create_user")}
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-md">
              <DialogHeader>
                <DialogTitle className="font-serif text-xl">{t("site.create_new_user")}</DialogTitle>
                <DialogDescription className="text-muted-foreground">
                  {t("site.add_a_new_user_to_the_system_they_will_be_able_to_log_in_immediately")}
                </DialogDescription>
              </DialogHeader>
              <form onSubmit={handleCreateUser} className="space-y-5 mt-2">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="firstName">{t("site.first_name")}</Label>
                    <Input
                      id="firstName"
                      required
                      value={form.firstName}
                      onChange={(e) => setForm((f) => ({ ...f, firstName: e.target.value }))}
                      placeholder={t("site.john")}
                      className="rounded-xl"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="lastName">{t("site.last_name")}</Label>
                    <Input
                      id="lastName"
                      required
                      value={form.lastName}
                      onChange={(e) => setForm((f) => ({ ...f, lastName: e.target.value }))}
                      placeholder={t("site.doe")}
                      className="rounded-xl"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="email">{t("site.email")}</Label>
                  <Input
                    id="email"
                    type="email"
                    required
                    value={form.email}
                    onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                    placeholder={t("site.john_example_com")}
                    className="rounded-xl"
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="password">{t("auth.password")}</Label>
                  <Input
                    id="password"
                    type="password"
                    required
                    minLength={6}
                    value={form.password}
                    onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                    placeholder={t("site.min_6_characters")}
                    className="rounded-xl"
                  />
                </div>

                <div className="space-y-2">
                  <Label htmlFor="role">{t("site.role")}</Label>
                  <Select value={form.role} onValueChange={(value) => setForm((f) => ({ ...f, role: value }))}>
                    <SelectTrigger className="w-full rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="admin">{t("roles.admin")}</SelectItem>
                      <SelectItem value="project_manager">{t("roles.project_manager")}</SelectItem>
                      <SelectItem value="team_member">{t("roles.team_member")}</SelectItem>
                      <SelectItem value="donor">{t("roles.donor")}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2">
                  <Label htmlFor="department">{t("site.department")} <span className="text-muted-foreground font-normal">{t("site.optional")}</span></Label>
                  <Input
                    id="department"
                    value={form.department}
                    onChange={(e) => setForm((f) => ({ ...f, department: e.target.value }))}
                    placeholder={t("site.e_g_engineering")}
                    className="rounded-xl"
                  />
                </div>

                {error && (
                  <div className="rounded-xl bg-rose-pale px-4 py-3">
                    <p className="text-sm text-rose-muted">{error}</p>
                  </div>
                )}

                <DialogFooter>
                  <Button type="button" variant="ghost" onClick={() => { setDialogOpen(false); resetForm(); }}>
                    {t("site.cancel")}
                  </Button>
                  <Button type="submit" disabled={submitting} className="rounded-xl">
                    {submitting ? t("site.creating") : t("site.create_user")}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      </header>

      {/* Search */}
      <div className="relative mb-8 max-w-md">
        <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
        <Input
          placeholder={t("site.search_users")}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          className="pl-10 rounded-xl bg-card"
        />
      </div>

      {actionError && (
        <div className="mb-6 rounded-xl bg-rose-pale px-4 py-3" role="alert">
          <p className="text-sm text-rose-muted">{actionError}</p>
        </div>
      )}

      {/* Users list */}
      {filteredUsers.length === 0 ? (
        <div className="py-20 text-center">
          <Users className="h-10 w-10 mx-auto mb-3 text-primary/25" />
          <p className="text-sm text-muted-foreground">
            {searchQuery.trim() ? t("site.no_users_match_your_search") : t("site.no_users_found")}
          </p>
        </div>
      ) : (
        <div className="bg-card rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border">
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.name")}</th>
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.email")}</th>
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.role")}</th>
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.department")}</th>
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.status")}</th>
                  <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.joined")}</th>
                  {isAdmin && (
                    <th className="px-5 py-3.5 text-left font-medium text-xs uppercase tracking-wider text-muted-foreground">{t("site.actions", { defaultValue: "Actions" })}</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {filteredUsers.map((user) => {
                  const roleConfig = ROLE_CONFIG[user.role] || ROLE_CONFIG.team_member;
                  const RoleIcon = roleConfig.icon;
                  const isSelf = user.id === currentUser.id;
                  const rowBusy = pendingUserId === user.id;
                  return (
                    <tr key={user.id} className={`hover:bg-muted/30 transition-colors ${user.isActive ? "" : "opacity-60"}`}>
                      <td className="px-5 py-3.5 font-medium text-foreground">
                        {user.firstName} {user.lastName}
                        {isSelf && (
                          <span className="ml-2 text-xs font-normal text-muted-foreground">{t("site.you_label", { defaultValue: "(you)" })}</span>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-muted-foreground">{user.email}</td>
                      <td className="px-5 py-3.5">
                        {isAdmin ? (
                          <Select
                            value={user.role}
                            onValueChange={(value) => handleRoleChange(user, value)}
                            disabled={isSelf || rowBusy}
                          >
                            <SelectTrigger
                              className="h-8 w-44 rounded-xl text-xs"
                              aria-label={t("site.role_for_user", { defaultValue: "Role for {{name}}", name: userName(user) })}
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="admin">{t("roles.admin")}</SelectItem>
                              <SelectItem value="project_manager">{t("roles.project_manager")}</SelectItem>
                              <SelectItem value="team_member">{t("roles.team_member")}</SelectItem>
                              <SelectItem value="donor">{t("roles.donor")}</SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold ${roleConfig.bg} ${roleConfig.text}`}>
                            <RoleIcon className="h-3 w-3" />
                            {t(roleConfig.label)}
                          </span>
                        )}
                      </td>
                      <td className="px-5 py-3.5 text-muted-foreground">{user.department || "—"}</td>
                      <td className="px-5 py-3.5">
                        <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold ${
                          user.isActive ? "bg-sage-pale text-primary" : "bg-muted text-muted-foreground"
                        }`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${user.isActive ? "bg-primary" : "bg-muted-foreground"}`} />
                          {user.isActive ? t("site.active") : t("site.inactive")}
                        </span>
                      </td>
                      <td className="px-5 py-3.5 text-muted-foreground">
                        {new Date(user.createdAt).toLocaleDateString()}
                      </td>
                      {isAdmin && (
                        <td className="px-5 py-3.5">
                          <Button
                            type="button"
                            size="sm"
                            variant={user.isActive ? "outline" : "default"}
                            className="rounded-xl"
                            disabled={isSelf || rowBusy}
                            onClick={() => handleToggleActive(user)}
                          >
                            {user.isActive
                              ? t("site.deactivate")
                              : t("site.activate")}
                          </Button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
