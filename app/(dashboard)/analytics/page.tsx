"use client";

import { useEffect, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { MapPin, Maximize, TrendingUp, Activity } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import {
  getSeasonSummary,
  getCropStructureReport,
  getOperationsSummary,
  getInventorySummary,
  type SeasonSummary,
  type CropStructureReport,
  type OperationsSummary,
  type InventorySummary,
} from "@/lib/services/analytics";
import { supabase } from "@/lib/supabase/client";
import { useLanguage } from "@/lib/contexts/language-context";
import { localizeMaterialType, localizeOperationType, localizeUnit } from "@/lib/i18n/helpers";
import { useAuth } from "@/lib/contexts/auth-context";
import { selectCurrentSeason } from "@/lib/seasons/current-season";
import { formatDateOnly } from "@/lib/dates/date-only";

type AnalyticsState = "loading" | "loaded" | "error" | "no-season";

export default function AnalyticsPage() {
  const [seasons, setSeasons] = useState<Array<{ id: string; name: string; year: number }>>([]);
  const [selectedSeasonId, setSelectedSeasonId] = useState<string>("");
  const [seasonSummary, setSeasonSummary] = useState<SeasonSummary>({
    totalFields: 0,
    totalPlantedArea: 0,
    totalFallowArea: 0,
    totalExpectedYield: 0,
    totalOperations: 0,
  });
  const [cropReport, setCropReport] = useState<CropStructureReport[]>([]);
  const [operationsSummary, setOperationsSummary] = useState<OperationsSummary[]>([]);
  const [inventorySummary, setInventorySummary] = useState<InventorySummary[]>([]);
  const [state, setState] = useState<AnalyticsState>("loading");
  const [loadError, setLoadError] = useState<string | null>(null);
  const { profile } = useAuth();
  const { language } = useLanguage();
  const t = (ru: string, kz: string, en: string) =>
    language === "ru" ? ru : language === "kz" ? kz : en;

  useEffect(() => {
    async function loadSeasons() {
      if (!profile?.company_id) return;
      setState("loading");
      setLoadError(null);

      const { data, error } = await supabase
        .from("seasons")
        .select("id,name,year,archived")
        .eq("company_id", profile.company_id)
        .eq("archived", false)
        .order("year", { ascending: false });

      if (error) {
        setLoadError(error.message);
        setState("error");
        return;
      }
      const rows = (data || []).map((row: any) => ({
        id: String(row.id),
        name: String(row.name || row.year),
        year: Number(row.year),
        archived: Boolean(row.archived),
      }));
      const current = selectCurrentSeason(rows, new Date().getFullYear());
      setSeasons(rows);
      setSelectedSeasonId(current?.id || "");
      if (!current) setState("no-season");
    }

    void loadSeasons();
  }, [profile?.company_id]);

  useEffect(() => {
    async function loadAnalytics() {
      if (!selectedSeasonId) return;
      setState("loading");
      setLoadError(null);
      try {
        const [summary, crop, operations, inventory] = await Promise.all([
          getSeasonSummary(selectedSeasonId),
          getCropStructureReport(selectedSeasonId),
          getOperationsSummary(selectedSeasonId),
          getInventorySummary(),
        ]);

        setSeasonSummary(summary);
        setCropReport(crop);
        setOperationsSummary(operations);
        setInventorySummary(inventory);
        setState("loaded");
      } catch (error) {
        setLoadError(error instanceof Error ? error.message : "Не удалось загрузить данные");
        setState("error");
      }
    }

    loadAnalytics();
  }, [selectedSeasonId]);

  return (
    <div>
      <PageHeader
        title={t("Отчеты и аналитика", "Есептер және аналитика", "Reports & Analytics")}
        description={t("Комплексный обзор ваших сельхозопераций", "Ауылшаруашылық операцияларыңыздың толық шолуы", "Comprehensive overview of your agricultural operations")}
      />

      <div className="mb-6">
        <Card>
          <CardHeader>
            <CardTitle>{t("Выбор сезона", "Маусымды таңдау", "Select Season")}</CardTitle>
          </CardHeader>
          <CardContent>
            <Select value={selectedSeasonId} onValueChange={setSelectedSeasonId}>
              <SelectTrigger className="w-full md:w-96">
                <SelectValue placeholder={t("Выберите сезон", "Маусымды таңдаңыз", "Select a season")} />
              </SelectTrigger>
              <SelectContent>
                {seasons.map((season) => (
                  <SelectItem key={season.id} value={season.id}>
                    {season.year} - {season.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </CardContent>
        </Card>
      </div>

      {state === "loading" ? (
        <div className="text-center py-12">
          <p className="text-muted-foreground">{t("Загрузка аналитики...", "Аналитика жүктелуде...", "Loading analytics...")}</p>
        </div>
      ) : state === "error" ? (
        <Card className="border-red-500/40">
          <CardContent className="py-8 text-center">
            <p className="font-semibold text-red-600">
              {t("Не удалось загрузить данные", "Деректерді жүктеу мүмкін болмады", "Failed to load data")}
            </p>
          </CardContent>
        </Card>
      ) : state === "no-season" ? (
        <Card>
          <CardContent className="py-8 text-center text-sm text-muted-foreground">
            {t("Нет активного сезона.", "Белсенді маусым жоқ.", "No active season.")}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-6">
          <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-5">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  {t("Всего полей", "Барлық алаңдар", "Total Fields")}
                </CardTitle>
                <MapPin className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{seasonSummary.totalFields}</div>
                <p className="text-xs text-muted-foreground mt-1">
                  {selectedSeasonId ? t("Поля в выбранном сезоне", "Таңдалған маусымдағы алаңдар", "Fields in selected season") : t("Выберите сезон", "Маусымды таңдаңыз", "Select a season")}
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  {t("Площадь посева", "Егіс ауданы", "Planted Area")}
                </CardTitle>
                <Maximize className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  {seasonSummary.totalPlantedArea.toFixed(2)} {localizeUnit("ha", language)}
                </div>
                <p className="text-xs text-muted-foreground mt-1">{t("Общая площадь в обработке", "Өңделіп жатқан жалпы аудан", "Total area under cultivation")}</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  {t("Ожидаемый урожай", "Күтілетін өнім", "Expected Yield")}
                </CardTitle>
                <TrendingUp className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  {seasonSummary.totalExpectedYield.toFixed(2)} {localizeUnit("t", language)}
                </div>
                <p className="text-xs text-muted-foreground mt-1">{t("Прогноз общего урожая", "Жалпы өнім болжамы", "Projected total harvest")}</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  {t("Площадь пара", "Сүрі жер ауданы", "Fallow Area")}
                </CardTitle>
                <Maximize className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">
                  {seasonSummary.totalFallowArea.toFixed(2)} {localizeUnit("ha", language)}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">{t("Не входит в площадь посева", "Егіс ауданына кірмейді", "Excluded from planted area")}</p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="flex flex-row items-center justify-between pb-2">
                <CardTitle className="text-sm font-medium text-muted-foreground">
                  {t("Операции", "Операциялар", "Operations")}
                </CardTitle>
                <Activity className="h-4 w-4 text-muted-foreground" />
              </CardHeader>
              <CardContent>
                <div className="text-2xl font-bold">{seasonSummary.totalOperations}</div>
                <p className="text-xs text-muted-foreground mt-1">{t("Всего зафиксировано операций", "Тіркелген операциялар саны", "Total operations recorded")}</p>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>{t("Отчет по структуре посевов", "Егіс құрылымы бойынша есеп", "Crop Structure Report")}</CardTitle>
            </CardHeader>
            <CardContent>
              {cropReport.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  {t("Нет данных по структуре посевов для выбранного сезона.", "Таңдалған маусым үшін егіс құрылымы деректері жоқ.", "No crop structure data for the selected season.")}
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("Культура", "Дақыл", "Crop")}</TableHead>
                      <TableHead>{t("Сорт", "Сорт", "Variety")}</TableHead>
                      <TableHead>{t("Репродукция", "Репродукция", "Reproduction")}</TableHead>
                      <TableHead className="text-right">{t("Кол-во полей", "Алаң саны", "Fields Count")}</TableHead>
                      <TableHead className="text-right">{t("Общая площадь (га)", "Жалпы аудан (га)", "Total Area (ha)")}</TableHead>
                      <TableHead className="text-right">{t("Ожидаемый урожай (т)", "Күтілетін өнім (т)", "Expected Yield (t)")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {cropReport.map((report, index) => (
                      <TableRow key={index}>
                        <TableCell className="font-medium">{report.cropName}</TableCell>
                        <TableCell>{report.varietyName || "—"}</TableCell>
                        <TableCell>{report.reproductionName || "—"}</TableCell>
                        <TableCell className="text-right">{report.fieldsCount}</TableCell>
                        <TableCell className="text-right">{report.totalArea.toFixed(2)}</TableCell>
                        <TableCell className="text-right">
                          {report.expectedYield.toFixed(2)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("Сводка операций", "Операциялар жиыны", "Operations Summary")}</CardTitle>
            </CardHeader>
            <CardContent>
              {operationsSummary.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("Операции пока не зафиксированы.", "Операциялар әлі тіркелмеген.", "No operations recorded yet.")}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("Тип операции", "Операция түрі", "Operation Type")}</TableHead>
                      <TableHead className="text-right">{t("Всего записей", "Жалпы жазба", "Total Records")}</TableHead>
                      <TableHead>{t("Последняя дата", "Соңғы күн", "Last Date")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {operationsSummary.map((summary, index) => (
                      <TableRow key={index}>
                        <TableCell className="font-medium">{localizeOperationType(summary.operationType, language)}</TableCell>
                        <TableCell className="text-right">{summary.totalRecords}</TableCell>
                        <TableCell>
                          {summary.lastDate ? formatDateOnly(summary.lastDate, language === "en" ? "en-US" : language === "kz" ? "kk-KZ" : "ru-RU") : "-"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("Текущие остатки хозяйства", "Шаруашылықтың ағымдағы қалдықтары", "Current farm inventory")}</CardTitle>
            </CardHeader>
            <CardContent>
              {inventorySummary.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t("Нет данных по остаткам.", "Қалдық деректері жоқ.", "No inventory data available.")}</p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t("Продукт", "Өнім", "Product")}</TableHead>
                      <TableHead>{t("Тип", "Түрі", "Type")}</TableHead>
                      <TableHead className="text-right">{t("Общее количество", "Жалпы саны", "Total Quantity")}</TableHead>
                      <TableHead className="text-right">{t("Кол-во складов", "Қойма саны", "Warehouses Count")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {inventorySummary.map((summary, index) => (
                      <TableRow key={index}>
                        <TableCell className="font-medium">{summary.productName}</TableCell>
                        <TableCell>
                          <Badge
                            variant="secondary"
                            className={
                              summary.productType === "seed"
                                ? "bg-green-100 text-green-800 hover:bg-green-100"
                                : summary.productType === "fertilizer"
                                ? "bg-blue-100 text-blue-800 hover:bg-blue-100"
                                : "bg-orange-100 text-orange-800 hover:bg-orange-100"
                            }
                          >
                            {localizeMaterialType(summary.productType, language)}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          {summary.totalQuantity.toFixed(2)}
                        </TableCell>
                        <TableCell className="text-right">{summary.warehousesCount}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
