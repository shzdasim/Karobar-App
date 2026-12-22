import {useSaleSystem} from "@/context/SaleSystemContext.jsx";
import PurchaseInvoiceFormTax from "./PurchaseInvoiceFormTax.jsx";
import PurchaseInvoiceFormLegacy from "./PurchaseInvoiceFormLegacy.jsx";
import {hasSavedPurchaseTaxes} from "@/utils/purchaseTaxFields.js";
export {PAYMENT_METHOD_OPTIONS} from "./PurchaseInvoiceFormLegacy.jsx";
export default function PurchaseInvoiceForm(props){const{loading,purchaseTaxFields}=useSaleSystem();if(loading)return <div className="p-6">Loading…</div>;const useTax=purchaseTaxFields?.enabled!==false||hasSavedPurchaseTaxes(props.initialData);return useTax?<PurchaseInvoiceFormTax {...props}/>:<PurchaseInvoiceFormLegacy {...props}/>}
